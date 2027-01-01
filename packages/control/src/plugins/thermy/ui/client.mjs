// Zero-bare-import browser ESM module served at /v1/plugins/thermy/ui.js.
// Consumes React, Magnesium parts/primitives/loadChat, brand.Thermy, client, navigate,
// registerTab, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "thermy";

export function isApplePlatform(nav) {
  const target = nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  if (!target) return false;
  const platform = target.userAgentData?.platform || target.platform || "";
  if (platform) {
    return /mac|iphone|ipad|ipod/i.test(platform);
  }
  return /mac os x|macintosh|iphone|ipad|ipod/i.test(target.userAgent || "");
}

export function formatModShortcut(key, apple = isApplePlatform()) {
  const k = key.length === 1 ? key.toUpperCase() : key;
  return apple ? `⌘${k}` : `Ctrl+${k}`;
}

const PERMISSION_MODES = [
  {
    value: "ask",
    label: "Ask",
    about: "Asks you before anything other than a read-only lookup.",
  },
  {
    value: "auto",
    label: "Auto",
    about: "A reviewer model checks changes against what you said, and asks you when it's unsure.",
  },
  {
    value: "yolo",
    label: "Yolo",
    about:
      "Runs every action in Thermy's grant without asking, except Tier 3 judge edits (which still require per-call approval).",
  },
];

const EFFORT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const AUTO_BRIEF_EFFORT_OPTIONS = [
  { value: "low", label: "Low (recommended)" },
  { value: "default", label: "Same as Thermy" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const REACTION_KIND_GROUPS = [
  {
    id: "audit",
    label: "Audit holds & timeouts",
    kinds: ["audit_hold", "audit_timeout"],
  },
  {
    id: "approval",
    label: "Promotion approvals",
    kinds: ["approval"],
  },
  {
    id: "breakers",
    label: "Circuit breakers & infra crashes",
    kinds: ["build_loop", "goal_stalled", "worker_blocked", "infra_paused"],
  },
  {
    id: "research",
    label: "Research pauses & question proposals",
    kinds: ["research_oscillation", "research_question_proposal"],
  },
  {
    id: "other",
    label: "Planner failures & custom alerts",
    kinds: ["planner_failed", "custom"],
  },
];

const ALL_REACTION_NEED_KINDS = REACTION_KIND_GROUPS.flatMap((g) => g.kinds);

function isReactionGroupEnabled(autoBriefKinds, group) {
  if (!Array.isArray(autoBriefKinds) || autoBriefKinds.length === 0) return true;
  return group.kinds.some((k) => autoBriefKinds.includes(k));
}

function computeNextAutoBriefKinds(autoBriefKinds, group, nextEnabled) {
  const base =
    !Array.isArray(autoBriefKinds) || autoBriefKinds.length === 0
      ? new Set(ALL_REACTION_NEED_KINDS)
      : new Set(autoBriefKinds);
  for (const k of group.kinds) {
    if (nextEnabled) base.add(k);
    else base.delete(k);
  }
  if (base.size === 0) return { empty: true, kinds: [] };
  if (ALL_REACTION_NEED_KINDS.every((k) => base.has(k))) return { empty: false, kinds: [] };
  return { empty: false, kinds: Array.from(base) };
}

export function parseInboxItemQuery(query) {
  const raw =
    typeof query === "string"
      ? query
      : typeof window !== "undefined"
        ? (window.location.hash.split("?")[1] ?? "")
        : "";
  if (!raw) return "";
  try {
    return (new URLSearchParams(raw).get("item") || "").trim();
  } catch {
    return "";
  }
}

export function buildInboxItemHash(itemId) {
  const trimmed = typeof itemId === "string" ? itemId.trim() : "";
  return trimmed ? `#/plugins/inbox?item=${encodeURIComponent(trimmed)}` : "#/plugins/inbox";
}

export function buildInboxItemUrl(
  itemId,
  loc = typeof window !== "undefined" ? window.location : null,
) {
  const hash = buildInboxItemHash(itemId);
  if (!loc?.origin || loc.origin === "null") return hash;
  const pathname = typeof loc.pathname === "string" && loc.pathname ? loc.pathname : "/";
  const search = typeof loc.search === "string" ? loc.search : "";
  return `${loc.origin}${pathname}${search}${hash}`;
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand copy for non-HTTPS LAN sessions.
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatBriefingDuration(durationMs) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function normalizeInvestigationSteps(detailSteps, turnSteps) {
  if (Array.isArray(turnSteps) && turnSteps.length > 0) {
    return turnSteps.map((s, idx) => normalizeTraceStep(s, idx)).filter(Boolean);
  }
  if (!Array.isArray(detailSteps) || detailSteps.length === 0) return [];
  return detailSteps
    .filter((s) => s && typeof s === "object")
    .map((s, idx) => ({
      type: "tool",
      id: `inv_${idx}_${String(s.tool || "tool")}`,
      name: String(s.tool || "tool"),
      done: true,
      ...(s.ok === false ? { error: true } : {}),
      ...(s.summary ? { output: String(s.summary) } : {}),
      ...(typeof s.durationMs === "number" && Number.isFinite(s.durationMs)
        ? { durationMs: s.durationMs }
        : {}),
    }));
}

function resolveInboxRowHeadline(item) {
  if (item?.briefing?.status === "ready" && item.briefing.headline) {
    return item.briefing.headline;
  }
  const subj = String(item?.subject || "").trim();
  const raw = String(item?.rawSummary || "").trim();
  if (subj && subj.length <= 96 && (!raw || subj !== raw)) {
    return subj;
  }
  if (subj && subj.length <= 96) {
    return subj;
  }
  const kind = item?.kindLabel || "Alert";
  const camp = item?.campaignName || item?.runId || "run";
  return `${kind} on ${camp}`;
}

const REVIEWER_EFFORT_OPTIONS = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const VALID_NEED_RESOLUTIONS = new Set(["approve", "decline", "override", "resume", "dismiss"]);

export function normalizeNeedResolution(raw) {
  if (VALID_NEED_RESOLUTIONS.has(raw)) return raw;
  if (raw === "reject") return "decline";
  if (raw === "acknowledge") return "dismiss";
  return "dismiss";
}

export function normalizeInboxActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) {
    return [{ resolution: "dismiss", label: "Dismiss", primary: true }];
  }
  const seen = new Set();
  const out = [];
  for (const act of actions) {
    if (!act || typeof act !== "object") continue;
    const resolution = normalizeNeedResolution(act.resolution);
    if (seen.has(resolution)) continue;
    seen.add(resolution);
    let label = typeof act.label === "string" ? act.label.trim() : "";
    if (act.resolution === "reject" && (!label || label === "Reject")) label = "Decline";
    if (act.resolution === "acknowledge" && (!label || label === "Acknowledge")) label = "Dismiss";
    out.push({
      resolution,
      label: label || `${resolution.charAt(0).toUpperCase()}${resolution.slice(1)}`,
      primary: Boolean(act.primary),
    });
  }
  return out.length > 0 ? out : [{ resolution: "dismiss", label: "Dismiss", primary: true }];
}

function inboxActionTitle(kindLabel, resolution) {
  const kind = String(kindLabel ?? "")
    .trim()
    .toLowerCase();
  if (kind === "audit hold") {
    if (resolution === "approve") {
      return "Override the Auditor hold, release this attempt to judged (ready to promote), and resume the lane.";
    }
    if (resolution === "decline") {
      return "Agree with the Auditor, reject this candidate attempt, and resume the lane to fix the finding.";
    }
  }
  if (kind === "audit timeout") {
    if (resolution === "approve") {
      return "Override the Auditor timeout, release this attempt to judged (ready to promote), and resume the lane.";
    }
    if (resolution === "decline") {
      return "Reject this unaudited candidate attempt and resume the lane.";
    }
  }
  if (kind === "approval") {
    if (resolution === "approve") {
      return "Approve this candidate attempt and release it for promotion.";
    }
    if (resolution === "decline") {
      return "Reject this candidate attempt so it will not be promoted.";
    }
  }
  return undefined;
}

export function normalizeAttachment(file) {
  if (typeof file === "string") {
    const name = file.trim();
    return name ? { name } : null;
  }
  if (!file || typeof file !== "object") return null;
  const name = String(file.name ?? "").trim();
  if (!name) return null;
  return {
    ...(file.id ? { id: String(file.id) } : {}),
    name,
    ...(file.type ? { type: String(file.type) } : {}),
  };
}

export function attachmentDisplayName(file) {
  return typeof file === "string" ? file : String(file?.name ?? "");
}

const MAX_COMPOSER_ATTACHMENTS = 8;
const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i;
const NATIVE_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const GENERIC_PASTED_IMAGE_NAME_RE = /^(?:image(?:\.[a-z0-9]+)?|blob|clipboard(?:\.[a-z0-9]+)?)$/i;
const IMAGE_EXT_TO_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
const IMAGE_MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
};

function formatCompactUtcStamp(nowMs) {
  const d = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

export function isImageAttachment(file) {
  if (!file) return false;
  if (typeof file === "object") {
    const type = String(file.type ?? "")
      .trim()
      .toLowerCase();
    if (type.startsWith("image/") && type !== "image/svg+xml") return true;
  }
  const name = attachmentDisplayName(file).trim();
  return IMAGE_FILE_EXT_RE.test(name);
}

export function normalizeUploadFile(file, opts) {
  const rawType = String(file?.type ?? "").trim();
  const baseType = (rawType.split(";")[0] ?? "").trim().toLowerCase();
  const rawName = String(file?.name ?? "").trim();
  const baseName = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const sanitized = baseName.replace(/[\r\n\0]/g, "").slice(0, 255);
  const extMatch = /\.([a-z0-9]{1,10})$/i.exec(sanitized);
  const rawExt = extMatch?.[1]?.toLowerCase() ?? "";

  let contentType =
    baseType === "image/jpg" ? "image/jpeg" : baseType.startsWith("image/") ? baseType : rawType;
  if (
    (!contentType || contentType === "application/octet-stream") &&
    rawExt &&
    IMAGE_EXT_TO_MIME[rawExt]
  ) {
    contentType = IMAGE_EXT_TO_MIME[rawExt];
  }
  if (!contentType) {
    contentType = "application/octet-stream";
  }

  const isPaste = opts?.source === "paste";
  const isImg = contentType.startsWith("image/") && contentType !== "image/svg+xml";
  const needsGeneratedName =
    !sanitized || (isPaste && GENERIC_PASTED_IMAGE_NAME_RE.test(sanitized));

  let name = sanitized;
  if (needsGeneratedName) {
    const ext =
      IMAGE_MIME_TO_EXT[contentType] ||
      (rawExt && rawExt !== "bin" ? rawExt : isImg ? "png" : "bin");
    const stamp = formatCompactUtcStamp(opts?.nowMs ?? Date.now());
    const prefix = isPaste ? (isImg ? "pasted-image" : "pasted-file") : "attachment";
    const used = new Set(
      Array.from(opts?.existingNames ?? []).map((n) => String(n ?? "").toLowerCase()),
    );
    let candidate = `${prefix}-${stamp}.${ext}`;
    let counter = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${prefix}-${stamp}-${counter}.${ext}`;
      counter += 1;
    }
    name = candidate;
  }

  return { name, contentType };
}

export function extractClipboardFiles(clipboardData) {
  if (!clipboardData) return { files: [], shouldPreventDefault: false };
  const files = [];
  const items = clipboardData.items;
  if (items && typeof items.length === "number" && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item?.kind !== "file" || typeof item.getAsFile !== "function") continue;
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length === 0 && clipboardData.files && typeof clipboardData.files.length === "number") {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const f = clipboardData.files[i];
      if (f) files.push(f);
    }
  }
  if (files.length === 0) return { files: [], shouldPreventDefault: false };
  const plainText =
    typeof clipboardData.getData === "function"
      ? String(clipboardData.getData("text/plain") ?? "")
      : "";
  const trimmedPlain = plainText.trim();
  const matchesFileName =
    trimmedPlain.length > 0 && files.some((f) => String(f?.name ?? "").trim() === trimmedPlain);
  return {
    files,
    shouldPreventDefault: !trimmedPlain || matchesFileName,
  };
}

export function extractProviderModelIds(provider) {
  if (!provider || typeof provider !== "object") return [];
  const out = [];
  if (typeof provider.defaultModel === "string" && provider.defaultModel.trim()) {
    out.push(provider.defaultModel.trim());
  }
  if (Array.isArray(provider.modelIds)) {
    for (const id of provider.modelIds) {
      if (typeof id === "string" && id.trim()) out.push(id.trim());
    }
  }
  return Array.from(new Set(out));
}

export function computeIsNoModel(status, opts) {
  if (
    opts?.homeLoading !== true &&
    opts?.homeError !== true &&
    opts?.providersError !== true &&
    opts?.enabledProviders === 0
  ) {
    return true;
  }
  if (!status) return false;
  return !status.ready || (!status.model && Boolean(status.degradedReason));
}

const BASE_THERMY_TOOL_LABELS = {
  runs_get: {
    doing: "Checking run",
    done: "Checked run",
    failed: "Could not check run",
    gist: (i) => i?.runId,
  },
  runs_list: {
    doing: "Listing runs",
    done: "Listed runs",
    failed: "Could not list runs",
  },
  runs_get_campaign: {
    doing: "Reading campaign config",
    done: "Read campaign config",
    failed: "Could not read campaign",
    gist: (i) => i?.runId,
  },
  needs_list: {
    doing: "Reading open holds",
    done: "Read open holds",
    failed: "Could not read holds",
    gist: (i) => i?.runId,
  },
  attempts_list: {
    doing: "Reading recent attempts",
    done: "Read recent attempts",
    failed: "Could not read attempts",
    gist: (i) => i?.runId,
  },
  attempts_diff: {
    doing: "Inspecting attempt diff",
    done: "Inspected attempt diff",
    failed: "Could not read diff",
    gist: (i) => i?.attemptId,
  },
  attempts_logs: {
    doing: "Reading attempt logs",
    done: "Read attempt logs",
    failed: "Could not read logs",
    gist: (i) => i?.attemptId,
  },
  events_list: {
    doing: "Checking run events",
    done: "Checked run events",
    failed: "Could not read events",
    gist: (i) => i?.type ?? i?.runId,
  },
  logs_query: {
    doing: "Querying run logs",
    done: "Queried run logs",
    failed: "Could not query logs",
    gist: (i) => i?.runId ?? i?.q,
  },
  machines_list: {
    doing: "Checking machines",
    done: "Checked machines",
    failed: "Could not check machines",
  },
  machines_get: {
    doing: "Checking runner health",
    done: "Checked runner health",
    failed: "Could not check runner",
    gist: (i) => i?.machineId,
  },
  ideas_list: {
    doing: "Checking research ideas",
    done: "Checked research ideas",
    failed: "Could not read ideas",
    gist: (i) => i?.runId,
  },
  llm_requests_list: {
    doing: "Checking model requests",
    done: "Checked model requests",
    failed: "Could not read requests",
    gist: (i) => i?.runId,
  },
  campaigns_dry_run: {
    doing: "Validating campaign",
    done: "Validated campaign",
    failed: "Campaign validation failed",
    gist: (i) => i?.name,
  },
  campaigns_inspect_repo: {
    doing: "Inspecting repository",
    done: "Inspected repository",
    failed: "Could not inspect repository",
    gist: (i) => i?.repoUrl,
  },
  campaign_draft_update: {
    doing: "Updating live draft",
    done: "Updated live draft",
    failed: "Draft update rejected",
    gist: (i) => i?.name || i?.summary,
  },
  open_campaign_setup: {
    doing: "Opening Campaign Setup",
    done: "Opened Campaign Setup",
    failed: "Could not open Campaign Setup",
    gist: (i) => i?.templateId ?? i?.path,
  },
  runs_directives_mutate: {
    doing: "Updating steering rule",
    done: "Updated steering rule",
    failed: "Could not update steering rule",
    gist: (i) => i?.runId,
  },
  needs_resolve: {
    doing: "Resolving inbox item",
    done: "Resolved inbox item",
    failed: "Could not resolve inbox item",
    gist: (i) => i?.needId,
  },
  runs_pause: {
    doing: "Pausing run",
    done: "Paused run",
    failed: "Could not pause run",
    gist: (i) => i?.runId,
  },
  runs_wrap_up: {
    doing: "Wrapping up research run",
    done: "Requested research wrap-up",
    failed: "Could not wrap up research run",
    gist: (i) => i?.runId,
  },
  screen_read: {
    doing: "Reading current screen",
    done: "Read current screen",
    failed: "Could not read screen",
    gist: () => "active view",
  },
  screen_navigate: {
    doing: "Switching view",
    done: "Switched view",
    failed: "Could not switch view",
    gist: (i) => i?.tab ?? i?.kind,
  },
  docs_search: {
    doing: "Searching Thermite docs",
    done: "Searched Thermite docs",
    failed: "Could not search docs",
    gist: (i) => i?.query,
  },
  docs_read: {
    doing: "Reading Thermite docs",
    done: "Read Thermite docs",
    failed: "Could not read docs",
    gist: (i) => i?.slug,
  },
  inbox_list: {
    doing: "Checking Inbox",
    done: "Checked Inbox",
    failed: "Could not check Inbox",
    gist: (i) => i?.query ?? i?.filter,
  },
  inbox_get: {
    doing: "Reading Inbox item",
    done: "Read Inbox item",
    failed: "Could not read Inbox item",
    gist: (i) => i?.itemId,
  },
  kb_search: {
    doing: "Searching knowledge base",
    done: "Searched knowledge base",
    failed: "Could not search knowledge base",
    gist: (i) => i?.query,
  },
  kb_item_get: {
    doing: "Reading knowledge doc",
    done: "Read knowledge doc",
    failed: "Could not read knowledge doc",
    gist: (i) => i?.itemId ?? i?.path,
  },
  attempts_artifact_get: {
    doing: "Reading attempt artifact",
    done: "Read attempt artifact",
    failed: "Could not read artifact",
    gist: (i) => i?.path ?? i?.name,
  },
  web_search: {
    doing: "Searching the web",
    done: "Searched the web",
    failed: "Web search failed",
    gist: (i) => i?.query,
  },
  web_fetch: {
    doing: "Reading web page",
    done: "Read web page",
    failed: "Could not read web page",
    gist: (i) => i?.url,
  },
  web_research: {
    doing: "Researching the web",
    done: "Completed web research",
    failed: "Web research failed",
    gist: (i) => i?.question,
  },
  web_status: {
    doing: "Checking web providers",
    done: "Checked web providers",
    failed: "Could not check web providers",
  },
  web_providers_list: {
    doing: "Listing web providers",
    done: "Listed web providers",
    failed: "Could not list web providers",
  },
  pages_write: {
    doing: "Writing page",
    done: "Wrote page",
    failed: "Could not write page",
    gist: (i) => i?.title,
  },
  pages_edit: {
    doing: "Editing page",
    done: "Edited page",
    failed: "Could not edit page",
    gist: (i) => i?.id,
  },
  pages_html: {
    doing: "Building interactive page",
    done: "Built interactive page",
    failed: "Could not build page",
    gist: (i) => i?.title,
  },
  pages_data: {
    doing: "Updating page data",
    done: "Updated page data",
    failed: "Could not update page data",
    gist: (i) => i?.id,
  },
};

const THERMY_PAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const INTERNAL_APP_ROUTE_RE =
  /^\/(home|runs|compute|knowledge|explorer|campaigns|setup|profile|plugins)(?:\/|$|\?)/;
const SAVED_PAGE_TOOL_RE = /^(?:thermite_)?pages_(write|edit|html)$/;
const SAVED_PAGE_OUTPUT_RE =
  /^Saved\s+"((?:\\.|[^"\\])+)"\s+as\s+library:([A-Za-z0-9_-]{1,64}),\s+version\s+(\d+)/;
const MARKDOWN_CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
const LIBRARY_PAGE_EXT_RE = /\.(md|markdown|html?|txt|json|csv|ya?ml|log|xml|sql|toml|ini|conf)$/i;

export function parseThermyInternalLink(href, origin) {
  const raw = typeof href === "string" ? href.trim() : "";
  if (!raw) return null;

  if (raw.startsWith("library:")) {
    const id = raw.slice("library:".length).trim();
    return THERMY_PAGE_ID_RE.test(id) ? { kind: "page", id } : null;
  }

  let candidate = raw;
  if (/^https?:\/\//i.test(candidate)) {
    if (!origin) return null;
    try {
      const parsedUrl = new URL(candidate);
      if (parsedUrl.origin !== origin) return null;
      candidate = `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
    } catch {
      return null;
    }
  }

  if (candidate.startsWith("#/")) {
    candidate = candidate.slice(1);
  }
  if (!candidate.startsWith("/") || candidate.startsWith("//") || candidate.startsWith("/api/")) {
    return null;
  }

  let pathname = candidate;
  let search = "";
  const qIdx = candidate.indexOf("?");
  const hIdx = candidate.indexOf("#");
  const cut =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : -1;
  if (cut >= 0) {
    pathname = candidate.slice(0, cut);
    if (qIdx >= 0 && (hIdx < 0 || qIdx < hIdx)) {
      search = candidate.slice(qIdx, hIdx >= 0 ? hIdx : undefined);
    }
  }

  const pageMatch = /^\/(?:pages|library)\/([^/?#]+)\/?$/.exec(pathname);
  if (pageMatch) {
    let decoded = pageMatch[1];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (!THERMY_PAGE_ID_RE.test(decoded)) return null;
    let version;
    if (search) {
      const sp = new URLSearchParams(search);
      const rawVer = sp.get("version") ?? sp.get("v");
      if (rawVer) {
        const n = Number(rawVer);
        if (Number.isInteger(n) && n >= 1) version = n;
      }
    }
    return { kind: "page", id: decoded, ...(version !== undefined ? { version } : {}) };
  }

  if (INTERNAL_APP_ROUTE_RE.test(pathname)) {
    const routeRest = `${pathname}${search}`;
    return { kind: "route", hash: `#${routeRest}` };
  }

  return null;
}

export function normalizeThermyMarkdownLinks(text, origin) {
  const src = String(text ?? "");
  if (!src) return "";
  const segments = src.split(MARKDOWN_CODE_SEGMENT_RE);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      let out = seg;
      // 1. Library images: ![alt](library:<id>) -> authenticated Thermy library image endpoint
      out = out.replace(
        /!\[([^\]]*)\]\(library:([A-Za-z0-9_-]{1,64})\)/g,
        (_m, alt, id) => `![${alt}](/v1/plugins/thermy/library/${encodeURIComponent(id)})`,
      );
      // 2. Library page links: [label](library:<id>) -> /pages/<id> so MarkdownLink intercepts it
      out = out.replace(
        /(^|[^!])\[([^\]]+)\]\(library:([A-Za-z0-9_-]{1,64})\)/g,
        (_m, lead, label, id) => `${lead}[${label}](/pages/${encodeURIComponent(id)})`,
      );
      // 3. Hash page links: [label](#/pages/<id>) -> /pages/<id>
      out = out.replace(
        /(^|[^!])\[([^\]]+)\]\(#\/(pages\/[A-Za-z0-9_-]{1,64}(?:\?[^)\s]*)?)\)/g,
        (_m, lead, label, rest) => `${lead}[${label}](/${rest})`,
      );
      // 4. Hash internal app routes: [label](#/runs/...) -> /runs/...
      out = out.replace(
        /(^|[^!])\[([^\]]+)\]\(#\/((?:home|runs|compute|knowledge|explorer|campaigns|setup|profile|plugins)(?:\/[^)\s]*)?)\)/g,
        (_m, lead, label, rest) => `${lead}[${label}](/${rest})`,
      );
      // 5. Same-origin absolute /pages/<id> links -> /pages/<id>
      if (origin) {
        out = out.replace(
          /(^|[^!])\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
          (full, lead, label, urlStr) => {
            const parsed = parseThermyInternalLink(urlStr, origin);
            if (!parsed) return full;
            if (parsed.kind === "page") {
              const ver = parsed.version ? `?version=${parsed.version}` : "";
              return `${lead}[${label}](/pages/${encodeURIComponent(parsed.id)}${ver})`;
            }
            return `${lead}[${label}](${parsed.hash.slice(1)})`;
          },
        );
      }
      return out;
    })
    .join("");
}

export function extractSavedPagesFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const byId = new Map();
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const step = normalizeTraceStep(raw);
    if (step?.type !== "tool" || step.error) continue;
    const toolMatch = SAVED_PAGE_TOOL_RE.exec(step.name || "");
    if (!toolMatch) continue;
    const output = typeof step.output === "string" ? step.output.trim() : "";
    const savedMatch = SAVED_PAGE_OUTPUT_RE.exec(output);
    if (!savedMatch) continue;
    let title = savedMatch[1];
    try {
      title = JSON.parse(`"${savedMatch[1]}"`);
    } catch {
      // Keep raw captured title if JSON unescape fails.
    }
    const id = savedMatch[2];
    const version = Number(savedMatch[3]) || 1;
    const prev = byId.get(id);
    byId.set(id, {
      id,
      title,
      version,
      isHtml: toolMatch[1] === "html" || Boolean(prev?.isHtml),
    });
  }
  return Array.from(byId.values());
}

export function isLikelyPageLibraryItem(item) {
  if (!item || typeof item !== "object") return false;
  const mime = String(item.type || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mime.startsWith("image/") || mime === "application/pdf") return false;
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/x-yaml" ||
    mime === "application/yaml"
  ) {
    return true;
  }
  return LIBRARY_PAGE_EXT_RE.test(String(item.name || ""));
}

const MARKDOWN_TASK_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)[ xX](\])/;

export function findMarkdownTaskLines(text) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = { marker, len: fenceMatch[1].length };
      else if (fence.marker === marker && fenceMatch[1].length >= fence.len) fence = null;
      continue;
    }
    if (fence) continue;
    if (MARKDOWN_TASK_LINE_RE.test(line)) out.push(i);
  }
  return out;
}

export const THERMY_TOOL_LABELS = Object.fromEntries(
  Object.entries(BASE_THERMY_TOOL_LABELS).flatMap(([k, v]) => [
    [k, v],
    [`thermite_${k}`, v],
  ]),
);

export function lookupThermyToolLabel(name) {
  if (!name) return undefined;
  const bare = String(name).replace(/^thermite_/, "");
  return BASE_THERMY_TOOL_LABELS[bare];
}

export function normalizeTraceStep(step, idx = 0) {
  if (!step || typeof step !== "object") return null;
  if (step.type === "reasoning") {
    return { type: "reasoning", text: String(step.text ?? "") };
  }
  if (step.type === "tool") {
    return {
      type: "tool",
      id: String(step.id ?? `tool-${idx}`),
      name: String(step.name ?? "tool"),
      done: step.done !== undefined ? Boolean(step.done) : true,
      ...(step.error !== undefined ? { error: Boolean(step.error) } : {}),
      ...(step.input !== undefined ? { input: step.input } : {}),
      ...(step.inputPreview !== undefined ? { inputPreview: String(step.inputPreview) } : {}),
      ...(step.output !== undefined ? { output: String(step.output) } : {}),
      ...(typeof step.durationMs === "number" && Number.isFinite(step.durationMs)
        ? { durationMs: step.durationMs }
        : {}),
    };
  }
  if (step.kind === "reasoning" || step.kind === "thinking") {
    return { type: "reasoning", text: String(step.detail ?? step.label ?? "") };
  }
  return {
    type: "tool",
    id: String(step.id ?? `tool-${idx}`),
    name: String(step.name ?? step.label ?? step.kind ?? "tool"),
    done: step.status !== "running",
    ...(step.status === "error" || step.status === "failed" || step.error === true
      ? { error: true }
      : {}),
    ...(step.detail !== undefined ? { output: String(step.detail) } : {}),
  };
}

export function buildThermyReplyBlocks(turn) {
  const rawParts = Array.isArray(turn?.parts) && turn.parts.length > 0 ? turn.parts : null;
  if (!rawParts) {
    const blocks = [];
    const steps = (turn?.steps ?? []).map((s, idx) => normalizeTraceStep(s, idx)).filter(Boolean);
    if (steps.length > 0) blocks.push({ kind: "steps", steps });
    if (turn?.reply) blocks.push({ kind: "text", text: String(turn.reply) });
    return blocks;
  }
  const blocks = [];
  let stepIdx = 0;
  for (const part of rawParts) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text") {
      const text = String(part.text ?? "");
      if (!text) continue;
      const last = blocks[blocks.length - 1];
      if (last?.kind === "text") {
        last.text += text;
      } else {
        blocks.push({ kind: "text", text });
      }
      continue;
    }
    const normalized = normalizeTraceStep(part, stepIdx++);
    if (!normalized) continue;
    const last = blocks[blocks.length - 1];
    if (last?.kind === "steps") {
      last.steps.push(normalized);
    } else {
      blocks.push({ kind: "steps", steps: [normalized] });
    }
  }
  if (blocks.length === 0 && turn?.reply) {
    blocks.push({ kind: "text", text: String(turn.reply) });
  }
  return blocks;
}

export function captureActiveScreenSnapshot() {
  if (typeof document === "undefined") return { activeTab: undefined, screenSummary: undefined };
  const main = document.querySelector("main") ?? document.body;
  if (!main) return { activeTab: undefined, screenSummary: undefined };
  let activeTab;
  try {
    const tabEl = main.querySelector('[role="tab"][aria-selected="true"]');
    const t = tabEl?.textContent?.trim().replace(/\s+/g, " ");
    if (t) activeTab = t.slice(0, 80);
  } catch {
    // Ignore DOM query errors in non-browser test environments.
  }
  try {
    const clone = main.cloneNode(true);
    if (clone && typeof clone.querySelectorAll === "function") {
      for (const el of clone.querySelectorAll(
        '[data-thermy-overlay], script, style, noscript, svg, input[type="password"], [data-secret], textarea, input',
      )) {
        el.remove();
      }
    }
    const raw = (clone?.textContent ?? "").replace(/\s+/g, " ").trim();
    const screenSummary = raw ? raw.slice(0, 3500) : undefined;
    return { activeTab, screenSummary };
  } catch {
    return { activeTab, screenSummary: undefined };
  }
}

export function generateThermyClientId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `tab_${crypto.randomUUID()}`;
    }
  } catch {
    // Fallback when Web Crypto randomUUID is unavailable.
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveOverlayScope(routeContext, uiView) {
  const viewRoute = uiView?.route;
  const viewRun = uiView?.run;
  const kind = String(routeContext?.kind ?? viewRoute?.kind ?? "").trim();
  const rawPath = String(routeContext?.hash ?? routeContext?.path ?? viewRoute?.path ?? "").replace(
    /^#/,
    "",
  );
  const runId = routeContext?.runId ?? viewRun?.runId ?? viewRoute?.runId ?? "";
  const campaignId = routeContext?.campaignId ?? viewRun?.campaignId ?? viewRoute?.campaignId ?? "";
  const machineId = routeContext?.machineId ?? viewRoute?.machineId ?? "";
  const pluginId = routeContext?.pluginId ?? viewRoute?.pluginId ?? "";
  const rawLabel = String(routeContext?.label ?? viewRoute?.label ?? "").trim();
  const shortLabel = rawLabel.split(" · ")[0]?.trim() || "";
  const campaignName =
    routeContext?.campaignName ??
    viewRun?.campaignName ??
    viewRoute?.campaignName ??
    (runId && shortLabel ? shortLabel : "");

  if (kind === "run" || campaignId || runId) {
    const scopeId = campaignId || (runId ? `run:${runId}` : "");
    if (scopeId) {
      return {
        scopeKind: "campaign",
        scopeId,
        scopeKey: `campaign:${scopeId}`,
        ...(runId ? { runId } : {}),
        label: campaignName || shortLabel || scopeId,
      };
    }
  }

  if (kind === "machine" || machineId) {
    const scopeId = machineId ? `machine:${machineId}` : "compute";
    return {
      scopeKind: "page",
      scopeId,
      scopeKey: `page:${scopeId}`,
      label: shortLabel || (machineId ? `Machine ${machineId}` : "Compute"),
    };
  }

  if (kind === "plugin" || pluginId) {
    if (pluginId === "thermy") {
      return {
        scopeKind: "general",
        scopeId: "",
        scopeKey: "general:",
        label: shortLabel || "Thermy",
      };
    }
    if (pluginId) {
      const scopeId = `plugin:${pluginId}`;
      return {
        scopeKind: "page",
        scopeId,
        scopeKey: `page:${scopeId}`,
        label: shortLabel || pluginId,
      };
    }
  }

  if (kind === "setup" || rawPath.startsWith("/setup")) {
    return {
      scopeKind: "page",
      scopeId: "setup",
      scopeKey: "page:setup",
      label: shortLabel || "Setup",
    };
  }

  if (kind === "campaigns" || rawPath.startsWith("/campaigns")) {
    const isNew =
      rawPath.startsWith("/campaigns/new") || shortLabel.toLowerCase() === "new campaign";
    const scopeId = isNew ? "campaigns:new" : "campaigns";
    return {
      scopeKind: "page",
      scopeId,
      scopeKey: `page:${scopeId}`,
      label: isNew ? "New campaign" : shortLabel || "Campaigns",
    };
  }

  if (kind && kind !== "home") {
    return {
      scopeKind: "page",
      scopeId: kind,
      scopeKey: `page:${kind}`,
      label: shortLabel || kind.charAt(0).toUpperCase() + kind.slice(1),
    };
  }

  if (rawPath && rawPath !== "/") {
    const seg = rawPath.replace(/^\/+/, "").split("/")[0]?.trim();
    if (seg && seg !== "home") {
      return {
        scopeKind: "page",
        scopeId: seg,
        scopeKey: `page:${seg}`,
        label: shortLabel || seg.charAt(0).toUpperCase() + seg.slice(1),
      };
    }
  }

  return {
    scopeKind: "general",
    scopeId: "",
    scopeKey: "general:",
    label: shortLabel || "General",
  };
}

// =============================================================================
// Campaign Setup Helpers (URL Builder + Deterministic Zero-Token Briefings)
// =============================================================================

const THERMY_ROUTE_PATH_MAX_LEN = 512;
const THERMY_EPHEMERAL_QUERY_KEYS = ["prompt", "repo", "repoUrl"];
const THERMY_OVERFLOW_QUERY_KEYS = ["parentHandoffRef", "parentRunId"];

export function normalizeThermyRoutePath(rawHashOrPath, fallback = "#/") {
  const safeFallback =
    typeof fallback === "string" && fallback.trim()
      ? fallback.trim().slice(0, THERMY_ROUTE_PATH_MAX_LEN)
      : "#/";
  const raw = typeof rawHashOrPath === "string" ? rawHashOrPath.trim() : "";
  if (!raw) return safeFallback;
  const qIdx = raw.indexOf("?");
  if (qIdx < 0) {
    return raw.length <= THERMY_ROUTE_PATH_MAX_LEN ? raw : raw.slice(0, THERMY_ROUTE_PATH_MAX_LEN);
  }
  const base = raw.slice(0, qIdx) || safeFallback;
  let cleaned = raw;
  try {
    const params = new URLSearchParams(raw.slice(qIdx + 1));
    for (const key of THERMY_EPHEMERAL_QUERY_KEYS) {
      params.delete(key);
    }
    let qs = params.toString();
    cleaned = qs ? `${base}?${qs}` : base;
    if (cleaned.length > THERMY_ROUTE_PATH_MAX_LEN) {
      for (const key of THERMY_OVERFLOW_QUERY_KEYS) {
        params.delete(key);
        qs = params.toString();
        cleaned = qs ? `${base}?${qs}` : base;
        if (cleaned.length <= THERMY_ROUTE_PATH_MAX_LEN) break;
      }
    }
  } catch {
    cleaned = base;
  }
  if (cleaned.length <= THERMY_ROUTE_PATH_MAX_LEN) return cleaned;
  return base.length <= THERMY_ROUTE_PATH_MAX_LEN ? base : base.slice(0, THERMY_ROUTE_PATH_MAX_LEN);
}

function sanitizeUiViewForThermy(view) {
  if (!view || typeof view !== "object") return view;
  const route = view.route;
  if (!route || typeof route !== "object" || typeof route.path !== "string") return view;
  const nextPath = normalizeThermyRoutePath(route.path);
  if (nextPath === route.path) return view;
  return {
    ...view,
    route: {
      ...route,
      path: nextPath,
    },
  };
}

export function buildCampaignSetupHash(cmd) {
  const rawPath = String(cmd?.path ?? "").trim();
  const normPath =
    rawPath === "template-guided" || rawPath === "template-thermy"
      ? "template-guided"
      : rawPath === "guided" || rawPath === "thermy"
        ? "guided"
        : typeof cmd?.templateId === "string" && cmd.templateId.trim()
          ? "template-guided"
          : "guided";
  const parts = [`path=${encodeURIComponent(normPath)}`];
  const draftId = typeof cmd?.draftId === "string" ? cmd.draftId.trim() : "";
  const templateId = typeof cmd?.templateId === "string" ? cmd.templateId.trim() : "";
  const prompt = typeof cmd?.prompt === "string" ? cmd.prompt.trim() : "";
  const repoUrl = typeof cmd?.repoUrl === "string" ? cmd.repoUrl.trim() : "";
  const parentRunId = typeof cmd?.parentRunId === "string" ? cmd.parentRunId.trim() : "";
  const parentHandoffRef =
    typeof cmd?.parentHandoffRef === "string" ? cmd.parentHandoffRef.trim() : "";
  if (draftId) parts.push(`draft=${encodeURIComponent(draftId)}`);
  if (templateId) parts.push(`template=${encodeURIComponent(templateId)}`);
  if (prompt) parts.push(`prompt=${encodeURIComponent(prompt)}`);
  if (repoUrl) parts.push(`repo=${encodeURIComponent(repoUrl)}`);
  if (parentRunId) parts.push(`parentRunId=${encodeURIComponent(parentRunId)}`);
  if (parentHandoffRef) parts.push(`parentHandoffRef=${encodeURIComponent(parentHandoffRef)}`);
  return `#/campaigns/new?${parts.join("&")}`;
}

export function parseRequestedTemplateIdFromHash(hash) {
  const raw = String(hash ?? "");
  const qIdx = raw.indexOf("?");
  if (qIdx < 0) return "";
  try {
    const params = new URLSearchParams(raw.slice(qIdx + 1));
    return (params.get("template") ?? "").trim();
  } catch {
    return "";
  }
}

export function isGuidedTemplateHydrating(ctx, hash) {
  if (ctx?.entry !== "template_guided") return false;
  const requestedId = parseRequestedTemplateIdFromHash(hash);
  if (requestedId) {
    return ctx.template?.id !== requestedId;
  }
  return !ctx.template && !ctx.blankMode;
}

export function shouldResetGuidedSessionOnContextChange(prevKey, nextKey) {
  if (!prevKey || prevKey === nextKey) return false;
  if (
    prevKey === "template_guided:fresh" &&
    typeof nextKey === "string" &&
    nextKey.startsWith("template_guided:") &&
    nextKey !== "template_guided:fresh"
  ) {
    return false;
  }
  return true;
}

export function findMatchingCampaignDraftForSession(drafts, session) {
  if (!Array.isArray(drafts) || !session || typeof session !== "object") return null;
  const sid = typeof session.id === "string" ? session.id.trim() : "";
  const scopeId = typeof session.scopeId === "string" ? session.scopeId.trim() : "";
  if (!sid && !scopeId) return null;
  return (
    drafts.find((d) => {
      if (!d || typeof d !== "object" || d.status === "launched") return false;
      if (sid && d.guidedSessionId && d.guidedSessionId === sid) return true;
      if (scopeId && d.guidedScopeId && d.guidedScopeId === scopeId) return true;
      return false;
    }) ?? null
  );
}

function stripYamlScalarValue(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  const commentIdx = s.search(/\s+#/);
  if (commentIdx >= 0) {
    s = s.slice(0, commentIdx).trim();
  }
  return s;
}

function topLevelYamlScalar(yaml, key) {
  const norm = String(yaml ?? "").replace(/\r\n/g, "\n");
  const m = new RegExp(`^${key}[ \\t]*:[ \\t]*(.+)$`, "m").exec(norm);
  if (!m?.[1]) return "";
  const val = m[1].trim();
  if (val === "|" || val === ">" || val === "|-" || val === ">-") return "";
  return stripYamlScalarValue(val);
}

function topLevelYamlBlock(yaml, key) {
  const norm = String(yaml ?? "").replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  const headerRe = new RegExp(`^${key}[ \\t]*:[ \\t]*(?:#.*)?$`);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headerRe.test(lines[i] ?? "")) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return "";
  const block = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      block.push(line);
      continue;
    }
    if (!/^[ \t]/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function topLevelYamlList(yaml, key) {
  const norm = String(yaml ?? "").replace(/\r\n/g, "\n");
  const inline = new RegExp(`^${key}[ \\t]*:[ \\t]*\\[([^\\]]+)\\]`, "m").exec(norm);
  if (inline?.[1]) {
    return inline[1]
      .split(",")
      .map((s) => stripYamlScalarValue(s))
      .filter(Boolean);
  }
  const block = topLevelYamlBlock(norm, key);
  if (!block) return [];
  const out = [];
  for (const line of block.split("\n")) {
    const m = /^[ \t]+-[ \t]+(.+)$/.exec(line);
    if (m?.[1]) {
      const cleaned = stripYamlScalarValue(m[1]);
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function extractBlockScalar(block, key) {
  if (!block) return "";
  const m = new RegExp(`^[ \\t]+${key}[ \\t]*:[ \\t]*(.+)$`, "m").exec(block);
  return m?.[1] ? stripYamlScalarValue(m[1]) : "";
}

function extractSectionItemIds(yaml, sectionKey) {
  const block = topLevelYamlBlock(yaml, sectionKey);
  if (!block) return [];
  const matches = [...block.matchAll(/^[ \t]+-[ \t]*id[ \t]*:[ \t]*([^\s,}\n#]+)/gm)];
  return matches.map((m) => stripYamlScalarValue(m[1] ?? "")).filter(Boolean);
}

function extractGuardsSummary(yaml) {
  const block = topLevelYamlBlock(yaml, "guards");
  if (!block) return [];
  const guards = [];
  let cur = null;
  for (const line of block.split("\n")) {
    const itemStart = /^[ \t]+-[ \t]+(.*)$/.exec(line);
    if (itemStart) {
      if (cur?.metric) guards.push(cur);
      cur = {};
      const rest = itemStart[1] ?? "";
      const kv = /^([a-zA-Z_][a-zA-Z0-9_]*)[ \t]*:[ \t]*(.+)$/.exec(rest);
      if (kv?.[1] && kv[2]) cur[kv[1]] = stripYamlScalarValue(kv[2]);
      continue;
    }
    if (cur) {
      const kv = /^[ \t]+([a-zA-Z_][a-zA-Z0-9_]*)[ \t]*:[ \t]*(.+)$/.exec(line);
      if (kv?.[1] && kv[2]) cur[kv[1]] = stripYamlScalarValue(kv[2]);
    }
  }
  if (cur?.metric) guards.push(cur);
  return guards
    .map((g) =>
      g.metric && g.op && g.value !== undefined && g.value !== ""
        ? `\`${g.metric} ${g.op} ${g.value}\``
        : g.metric
          ? `\`${g.metric}\``
          : "",
    )
    .filter(Boolean);
}

export function buildPredefinedTemplateBriefing(tpl) {
  if (!tpl || typeof tpl !== "object") return "";
  const y = typeof tpl.yaml === "string" ? tpl.yaml : "";
  const mode = tpl.mode || topLevelYamlScalar(y, "mode") || "hill_climb";
  const name = tpl.name || topLevelYamlScalar(y, "name") || tpl.id || "Starter template";
  const summary = typeof tpl.summary === "string" ? tpl.summary.trim() : "";
  const device = topLevelYamlScalar(y, "device") || tpl.device || "";
  const editable = topLevelYamlList(y, "editable_paths");
  const buildCmd = topLevelYamlScalar(y, "build");
  const checkCmd = topLevelYamlScalar(y, "check");
  const runCmd = topLevelYamlScalar(y, "run");
  const scoreBlock = topLevelYamlBlock(y, "score");
  const metric = extractBlockScalar(scoreBlock, "metric") || topLevelYamlScalar(y, "metric");
  const direction =
    extractBlockScalar(scoreBlock, "direction") || topLevelYamlScalar(y, "direction");
  const guards = extractGuardsSummary(y);
  const goalIds = extractSectionItemIds(y, "goals");
  const questionIds = extractSectionItemIds(y, "questions");
  const objective = topLevelYamlScalar(y, "objective") || topLevelYamlScalar(y, "topic");
  const thesis = topLevelYamlScalar(y, "thesis");

  const modeUseCase =
    mode === "goal"
      ? "This is a **Goal** campaign template — used when your work has discrete pass/fail verification milestones and metric targets that agents must satisfy step-by-step."
      : mode === "research"
        ? "This is a **Research** campaign template — used for long-horizon literature review, hypothesis testing, and evidence-graded Q&A running directly on Control (no GPU/CPU runner needed)."
        : "This is a **Hill-Climb** campaign template — used to iteratively optimize a single benchmark metric while holding strict deterministic correctness guards.";

  const setupLines = [];
  if (mode === "research") {
    setupLines.push(
      "- **Execution:** Runs directly on Control (`wallPolicy: none`, no runner required)",
    );
    if (objective) setupLines.push(`- **Objective:** ${objective}`);
    if (thesis) setupLines.push(`- **Working thesis:** ${thesis}`);
    if (questionIds.length > 0) {
      setupLines.push(
        `- **Graded questions (${questionIds.length}):** ${questionIds.map((id) => `\`${id}\``).join(", ")}`,
      );
    }
  } else {
    setupLines.push(`- **Target device pool:** \`${device || "cpu"}\``);
    if (editable.length > 0) {
      setupLines.push(`- **Editable paths:** ${editable.map((p) => `\`${p}\``).join(", ")}`);
    }
    if (buildCmd) setupLines.push(`- **Build:** \`${buildCmd}\``);
    if (checkCmd) setupLines.push(`- **Check:** \`${checkCmd}\``);
    if (runCmd) setupLines.push(`- **Measure / run:** \`${runCmd}\``);
    if (mode === "goal" && goalIds.length > 0) {
      setupLines.push(
        `- **Goal milestones (${goalIds.length}):** ${goalIds.map((id) => `\`${id}\``).join(" → ")}`,
      );
    }
    if (mode === "hill_climb" && metric) {
      setupLines.push(
        `- **Primary score:** \`${metric}\` (${direction === "max" ? "maximize" : "minimize"})`,
      );
    }
    if (mode === "hill_climb" && guards.length > 0) {
      setupLines.push(`- **Correctness guards:** ${guards.join(", ")}`);
    }
    setupLines.push("- **Repository:** Auto Internal Repo until you connect a Git remote");
  }

  const headerLine = summary ? `**${name}** — ${summary}` : `**${name}**`;
  const nextPrompt =
    mode === "research"
      ? "**What would you like to do next?** Tell me the research topic, thesis, or questions you want to investigate so I can tailor `thermite.yaml` on the right, or click **Launch campaign** to run it as-is."
      : "**What would you like to do next?** Paste your Git repository URL above so I can inspect it and adapt these commands to your codebase, tell me which targets, guards, or machines to adjust, or click **Launch campaign** on the right to run it as-is.";

  return [
    headerLine,
    modeUseCase,
    `**How it's currently set up:**\n${setupLines.join("\n")}`,
    nextPrompt,
  ].join("\n\n");
}

export function buildPredefinedBlankModeBriefing(mode) {
  if (mode === "goal") {
    return [
      "You started from a blank **Goal** campaign skeleton — best when you have discrete pass/fail milestones (compile, tests, accuracy, throughput) that agents need to clear in order.",
      "**How it's currently set up:**\n- **Mode:** `goal` (empty milestone list)\n- **Target device:** `cpu` (change to `cuda`, `metal`, etc. anytime)\n- **Repository:** Auto Internal Repo unless you link a Git remote",
      "**What would you like to do next?** Paste your repository URL or describe the milestones you want to verify, and I'll draft `thermite.yaml` on the right.",
    ].join("\n\n");
  }
  if (mode === "research") {
    return [
      "You started from a blank **Research** campaign skeleton — best for open-ended literature reviews, trade-off studies, and hypothesis grading directly on Control.",
      "**How it's currently set up:**\n- **Mode:** `research` (runs on Control, no compute runner required)\n- **Objective / questions:** Empty skeleton ready for your topic and questions",
      "**What would you like to do next?** Tell me the topic, thesis, or questions you want to investigate and I'll draft a structured research plan on the right.",
    ].join("\n\n");
  }
  return [
    "You started from a blank **Hill-Climb** campaign skeleton — best when you have a single benchmark metric to push faster/higher while keeping strict correctness guards.",
    "**How it's currently set up:**\n- **Mode:** `hill_climb` (`time_ms` minimize placeholder, no build/run commands yet)\n- **Target device:** `cpu`\n- **Repository:** Auto Internal Repo unless you link a Git remote",
    "**What would you like to do next?** Paste your Git repository URL or describe what benchmark you want to optimize, and I'll inspect it and draft verified `thermite.yaml` on the right.",
  ].join("\n\n");
}

function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ts = typeof iso === "number" ? iso : Date.parse(String(iso));
  if (!Number.isFinite(ts)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 14) return `${diffDay}d ago`;
  try {
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return `${diffDay}d ago`;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTokens(n) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function runTone(status) {
  if (status === "running" || status === "bootstrapping") return "working";
  if (status === "completed" || status === "promoted") return "good";
  if (status === "failed" || status === "errored") return "wrong";
  if (status === "paused" || status === "waiting_human") return "needs";
  return "quiet";
}

function isRecentIso(iso) {
  if (!iso) return true;
  const ts = typeof iso === "number" ? iso : Date.parse(String(iso));
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts <= 7 * 24 * 60 * 60 * 1000;
}

function greetingForHour() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

// =============================================================================
// Explicit Thermy Plugin API Client (strict thermy.* actions only)
// =============================================================================

async function callThermy(rt, method, path, body) {
  if (typeof rt?.client?.callPlugin === "function") {
    return rt.client.callPlugin(method, path, body);
  }
  const isQuery = method === "GET" || method === "DELETE";
  let url = path;
  if (isQuery && body && typeof body === "object") {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const qStr = qs.toString();
    if (qStr) url = `${path}${path.includes("?") ? "&" : "?"}${qStr}`;
  }
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(!isQuery && body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(!isQuery && body !== undefined ? { body: JSON.stringify(body) } : {}),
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

export function createThermyApi(rt) {
  return {
    status: () => callThermy(rt, "GET", "/v1/plugins/thermy/status"),
    briefingGet: () => callThermy(rt, "GET", "/v1/plugins/thermy/briefing"),
    briefingRefresh: (input) =>
      callThermy(rt, "POST", "/v1/plugins/thermy/briefing/refresh", input ?? {}),
    sessionsList: (params) => callThermy(rt, "GET", "/v1/plugins/thermy/sessions", params),
    sessionGet: (sessionId, params) =>
      callThermy(rt, "GET", `/v1/plugins/thermy/sessions/${encodeURIComponent(sessionId)}`, params),
    send: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/send", input),
    stop: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/stop", input),
    newSession: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/sessions/new", input),
    permissionsGet: () => callThermy(rt, "GET", "/v1/plugins/thermy/permissions"),
    permissionsResolve: (askId, answer, note) =>
      callThermy(
        rt,
        "POST",
        `/v1/plugins/thermy/permissions/asks/${encodeURIComponent(askId)}/resolve`,
        { askId, answer, ...(note ? { note } : {}) },
      ),
    permissionsSetMode: (input) =>
      callThermy(rt, "PATCH", "/v1/plugins/thermy/permissions/mode", input),
    permissionsRuleDelete: (ruleId) =>
      callThermy(
        rt,
        "DELETE",
        `/v1/plugins/thermy/permissions/rules/${encodeURIComponent(ruleId)}`,
      ),
    configGet: () => callThermy(rt, "GET", "/v1/plugins/thermy/config"),
    configUpdate: (input) => callThermy(rt, "PATCH", "/v1/plugins/thermy/config", input),
    inboxList: (params) => callThermy(rt, "GET", "/v1/plugins/thermy/inbox", params),
    inboxGet: (itemId) =>
      callThermy(rt, "GET", `/v1/plugins/thermy/inbox/${encodeURIComponent(itemId)}`),
    inboxBriefingRefresh: (itemId, input) =>
      callThermy(
        rt,
        "POST",
        `/v1/plugins/thermy/inbox/${encodeURIComponent(itemId)}/briefing/refresh`,
        { itemId, ...(input ?? {}) },
      ),
    inboxUpdate: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/inbox/update", input),
    inboxReply: (itemId, text, files) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/inbox/${encodeURIComponent(itemId)}/reply`, {
        itemId,
        text,
        ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
      }),
    memoriesList: (params) => callThermy(rt, "GET", "/v1/plugins/thermy/memories", params),
    memoriesAdd: (text) => callThermy(rt, "POST", "/v1/plugins/thermy/memories", { text }),
    memoriesDelete: (memoryId) =>
      callThermy(rt, "DELETE", `/v1/plugins/thermy/memories/${encodeURIComponent(memoryId)}`),
    libraryList: (params) => callThermy(rt, "GET", "/v1/plugins/thermy/library", params),
    libraryDelete: (itemId) =>
      callThermy(rt, "DELETE", `/v1/plugins/thermy/library/${encodeURIComponent(itemId)}`),
    libraryUpload: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/library/upload", input),
    pageGet: (pageId, opts) =>
      callThermy(
        rt,
        "GET",
        `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}`,
        opts?.version ? { version: opts.version } : undefined,
      ),
    pageData: (pageId, n) =>
      callThermy(rt, "GET", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/data`, { n }),
    pageAllow: (pageId, n) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/allow`, { n }),
    pageTick: (pageId, input) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/tick`, input),
    pageRestore: (pageId, n) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/restore`, {
        n,
      }),
    pageSaved: (pageId, input) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/saved`, input),
    pageSay: (pageId, text) =>
      callThermy(rt, "POST", `/v1/plugins/thermy/pages/${encodeURIComponent(pageId)}/say`, {
        text,
      }),
    botPluginsList: () => callThermy(rt, "GET", "/v1/plugins/thermy/bot-plugins"),
    botPluginsSetEnabled: (pluginId, enabled) =>
      callThermy(
        rt,
        "POST",
        `/v1/plugins/thermy/bot-plugins/${encodeURIComponent(pluginId)}/enabled`,
        { pluginId, enabled },
      ),
    uiContextPush: (input) => callThermy(rt, "POST", "/v1/plugins/thermy/ui/context", input),
    uiCommandResult: (input) =>
      callThermy(rt, "POST", "/v1/plugins/thermy/ui/command-result", input),
    listProviders: async () => {
      if (typeof rt?.client?.call === "function") {
        const res = await rt.client.call("providers.list", {});
        return Array.isArray(res?.providers) ? res.providers : [];
      }
      return [];
    },
    listProviderModels: async (providerId) => {
      if (!providerId) return [];
      if (typeof rt?.client?.call === "function") {
        const res = await rt.client.call("providers.models", { providerId });
        const raw = Array.isArray(res?.models) ? res.models : [];
        return raw.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
      }
      return [];
    },
    resolveNeed: async (needIdOrInput, resolutionArg, opts) => {
      const raw =
        typeof needIdOrInput === "object" && needIdOrInput !== null
          ? needIdOrInput
          : {
              needId: needIdOrInput,
              resolution: resolutionArg,
              runId: opts?.runId,
              note: opts?.note,
            };
      const payload = {
        needId: raw.needId,
        ...(raw.runId ? { runId: raw.runId } : {}),
        resolution: normalizeNeedResolution(raw.resolution),
        ...(raw.note ? { note: raw.note } : {}),
      };
      if (typeof rt?.client?.call === "function") {
        return rt.client.call("needs.resolve", payload);
      }
      throw new Error("Thermite client unavailable for needs.resolve.");
    },
  };
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name || "file"}`));
    reader.onload = () => {
      const res = String(reader.result ?? "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.readAsDataURL(file);
  });
}

async function maybeConvertUnsupportedImageToPng(file, normalizedType) {
  if (
    !normalizedType.startsWith("image/") ||
    NATIVE_IMAGE_MIME_TYPES.has(normalizedType) ||
    normalizedType === "image/svg+xml"
  ) {
    return { blob: file, contentType: normalizedType, convertedToPng: false };
  }
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return { blob: file, contentType: normalizedType, convertedToPng: false };
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { blob: file, contentType: normalizedType, convertedToPng: false };
    ctx.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!pngBlob) return { blob: file, contentType: normalizedType, convertedToPng: false };
    return { blob: pngBlob, contentType: "image/png", convertedToPng: true };
  } catch {
    return { blob: file, contentType: normalizedType, convertedToPng: false };
  } finally {
    bitmap?.close?.();
  }
}

// =============================================================================
// Inline SVG Icons (Zero bare lucide-react imports)
// =============================================================================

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
  inbox: (h, cls = "size-4") =>
    svgIcon(
      h,
      [
        ["polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }],
        "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
      ],
      cls,
    ),
  flame: (h, cls = "size-4") =>
    svgIcon(
      h,
      [
        "M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z",
      ],
      cls,
    ),
  plus: (h, cls = "size-3.5") => svgIcon(h, ["M5 12h14", "M12 5v14"], cls),
  arrowUp: (h, cls = "size-4") => svgIcon(h, ["m5 12 7-7 7 7", "M12 19V5"], cls),
  arrowLeft: (h, cls = "size-3.5") => svgIcon(h, ["m12 19-7-7 7-7", "M19 12H5"], cls),
  square: (h, cls = "size-3.5") =>
    svgIcon(h, [["rect", { x: 5, y: 5, width: 14, height: 14, rx: 2, fill: "currentColor" }]], cls),
  shield: (h, cls = "size-4") =>
    svgIcon(
      h,
      [
        "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
      ],
      cls,
    ),
  paperclip: (h, cls = "size-4") =>
    svgIcon(
      h,
      [
        "m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48",
      ],
      cls,
    ),
  x: (h, cls = "size-3.5") => svgIcon(h, ["M18 6 6 18", "m6 6 12 12"], cls),
  check: (h, cls = "size-3.5") => svgIcon(h, ["M20 6 9 17l-5-5"], cls),
  copy: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        ["rect", { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }],
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
      ],
      cls,
    ),
  search: (h, cls = "size-3.5") =>
    svgIcon(h, [["circle", { cx: 11, cy: 11, r: 8 }], "m21 21-4.3-4.3"], cls),
  star: (h, cls = "size-3.5", filled = false) =>
    svgIcon(
      h,
      [
        [
          "polygon",
          {
            points:
              "12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2",
            ...(filled ? { fill: "currentColor" } : {}),
          },
        ],
      ],
      cls,
    ),
  archive: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        ["rect", { width: 20, height: 5, x: 2, y: 3, rx: 1 }],
        "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8",
        "M10 12h4",
      ],
      cls,
    ),
  mail: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        ["rect", { width: 20, height: 16, x: 2, y: 4, rx: 2 }],
        "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7",
      ],
      cls,
    ),
  mailOpen: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z",
        "m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10",
      ],
      cls,
    ),
  list: (h, cls = "size-3.5") =>
    svgIcon(h, ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"], cls),
  columns: (h, cls = "size-3.5") =>
    svgIcon(h, [["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }], "M12 3v18"], cls),
  chevronLeft: (h, cls = "size-3.5") => svgIcon(h, ["m15 18-6-6 6-6"], cls),
  chevronRight: (h, cls = "size-3.5") => svgIcon(h, ["m9 18 6-6-6-6"], cls),
  chevronDown: (h, cls = "size-3.5") => svgIcon(h, ["m6 9 6 6 6-6"], cls),
  externalLink: (h, cls = "size-3") =>
    svgIcon(
      h,
      ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
      cls,
    ),
  link: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
        "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
      ],
      cls,
    ),
  panelRight: (h, cls = "size-4") =>
    svgIcon(h, [["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }], "M15 3v18"], cls),
  sliders: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M21 4h-7",
        "M10 4H3",
        "M21 12h-9",
        "M8 12H3",
        "M21 20h-5",
        "M12 20H3",
        "M14 2v4",
        "M8 10v4",
        "M16 18v4",
      ],
      cls,
    ),
  maximize: (h, cls = "size-3.5") =>
    svgIcon(h, ["M15 3h6v6", "M9 21H3v-6", "M21 3l-7 7", "M3 21l7-7"], cls),
  fileText: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
        "M14 2v4a2 2 0 0 0 2 2h4",
        "M10 9H8",
        "M16 13H8",
        "M16 17H8",
      ],
      cls,
    ),
  image: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        ["rect", { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }],
        ["circle", { cx: 9, cy: 9, r: 2 }],
        "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21",
      ],
      cls,
    ),
  circleCheck: (h, cls = "size-3.5") =>
    svgIcon(h, [["circle", { cx: 12, cy: 12, r: 10 }], "m9 12 2 2 4-4"], cls),
  circleAlert: (h, cls = "size-3.5") =>
    svgIcon(h, [["circle", { cx: 12, cy: 12, r: 10 }], "M12 8v4", "M12 16h.01"], cls),
  trash: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6", "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"],
      cls,
    ),
  refreshCw: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
        "M21 3v5h-5",
        "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
        "M8 16H3v5",
      ],
      cls,
    ),
  folderGit: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M9 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v5",
        ["circle", { cx: 13, cy: 12, r: 2 }],
        "M18 19c-2.8 0-5-2.2-5-5v8",
        ["circle", { cx: 20, cy: 19, r: 2 }],
      ],
      cls,
    ),
  wrench: (h, cls = "size-3.5") =>
    svgIcon(
      h,
      [
        "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
      ],
      cls,
    ),
  download: (h, cls = "size-3.5") =>
    svgIcon(h, ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"], cls),
  loaderCircle: (h, cls = "size-3.5") => svgIcon(h, ["M21 12a9 9 0 1 1-6.219-8.56"], cls),
};

// =============================================================================
// Shared Reactive Store & Live SSE Manager
// =============================================================================

const SSE_HIDDEN_PAUSE_MS = 25_000;
const POST_TURN_REFRESH_COALESCE_MS = 500;

export function createThermyStore(rt) {
  const api = createThermyApi(rt);
  const clientId = generateThermyClientId();
  const listeners = new Set();
  const supersededSessionIds = new Set();
  const movedTargetSessionIds = new Set();
  const inFlight = new Map();
  const pendingDeltas = new Map();
  const lastPostTurnRefreshAt = new Map();
  let streamSource = null;
  let streamSessionId = null;
  let lastDesiredStreamSessionId = "";
  let reconnectTimer = null;
  let hiddenPauseTimer = null;
  let pausedForHidden = false;
  let needsReconnectSync = false;
  let sseActivated = false;
  let visibilityListener = null;
  let deltaRafId = null;
  let uiContextTimer = null;
  let lastUiContextHash = "";
  let overlaySyncSeq = 0;
  let pageLoadSeq = 0;
  let guidedDraftHandler = null;
  let cornerCloser = null;
  let disposed = false;

  let state = {
    clientId,
    booted: false,
    briefingLoaded: false,
    briefingRefreshing: false,
    providersLoaded: false,
    bootError: "",
    status: null,
    briefing: null,
    sessions: [],
    sessionDetails: {},
    activeSessionId: "",
    guidedSessionId: "",
    guidedScopeId: "",
    overlayScopeKind: "general",
    overlayScopeId: "",
    overlayScopeLabel: "General",
    overlayRunId: "",
    overlaySessionId: "",
    overlayLoadedScopeKey: "",
    pendingOverlayScope: null,
    compactedSessionIds: {},
    permissions: {
      mode: "ask",
      reviewerProvider: "",
      reviewerModel: "",
      reviewerEffort: "low",
      asks: [],
      rules: [],
    },
    config: {
      providerId: "",
      model: "",
      effort: "default",
      instructions: "",
      dailySpendCapUsd: null,
      soulOverride: null,
      defaultSoul: "",
      effectiveSoulSource: "default",
      idleCompactMinutes: 30,
      idleCompactTokens: 30000,
      autoBriefInbox: true,
      autoBriefHome: true,
      autoBriefEffort: "low",
      autoBriefKinds: [],
    },
    providers: [],
    providerModelsById: {},
    providerModelsLoading: {},
    inbox: [],
    inboxLoaded: false,
    inboxDetailsById: {},
    inboxDetailLoadingById: {},
    inboxDetailErrorById: {},
    inboxRefreshingById: {},
    unreadCount: 0,
    totalCount: 0,
    selectedInboxId: "",
    inboxPendingItemId: "",
    memories: [],
    library: [],
    botPlugins: [],
    streamingSessionId: "",
    sendingError: "",
    openPageId: "",
    openPageVersion: null,
    pageDetail: null,
    pageLoading: false,
    pageError: "",
    pageDataWaiting: false,
    pageBusy: false,
  };

  function emit() {
    for (const fn of listeners) fn();
  }

  function update(patch) {
    state = typeof patch === "function" ? patch(state) : { ...state, ...patch };
    emit();
  }

  function getState() {
    return state;
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function dedupeInFlight(key, fn) {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (inFlight.get(key) === p) inFlight.delete(key);
      });
    inFlight.set(key, p);
    return p;
  }

  function refreshStatus() {
    return dedupeInFlight("status", async () => {
      try {
        const status = await api.status();
        update((prev) => ({
          ...prev,
          status,
          unreadCount:
            typeof status?.unreadInboxCount === "number"
              ? status.unreadInboxCount
              : prev.unreadCount,
          permissions: status?.permissionMode
            ? { ...prev.permissions, mode: status.permissionMode }
            : prev.permissions,
          activeSessionId: prev.activeSessionId || status?.activeSessionId || "",
        }));
        return status;
      } catch (e) {
        update({ bootError: errMsg(e) });
        return null;
      }
    });
  }

  function refreshBriefing() {
    return dedupeInFlight("briefing", async () => {
      try {
        const briefing = await api.briefingGet();
        update({ briefing, briefingLoaded: true });
        return briefing;
      } catch {
        update({ briefingLoaded: true });
        return null;
      }
    });
  }

  async function triggerBriefingRefresh(opts) {
    update((prev) => ({
      ...prev,
      briefingRefreshing: true,
      sendingError: "",
      briefing: prev.briefing ? { ...prev.briefing, status: "updating" } : prev.briefing,
    }));
    try {
      const res = await api.briefingRefresh(opts ?? { force: true });
      await refreshBriefing();
      return res;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      await refreshBriefing();
      return null;
    } finally {
      update({ briefingRefreshing: false });
    }
  }

  const isPendingSessionId = (id) => typeof id === "string" && id.startsWith("__");

  function refreshSessions() {
    return dedupeInFlight("sessions", async () => {
      try {
        const res = await api.sessionsList({ limit: 40 });
        const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
        update((prev) => {
          const isGeneral = (s) => !s?.scopeKind || s.scopeKind === "general";
          const current =
            sessions.find((s) => isGeneral(s) && s.current && !supersededSessionIds.has(s.id)) ??
            sessions.find((s) => isGeneral(s) && !supersededSessionIds.has(s.id)) ??
            sessions.find((s) => s.current && !supersededSessionIds.has(s.id)) ??
            sessions.find((s) => !supersededSessionIds.has(s.id)) ??
            sessions[0];
          const keepPrev =
            Boolean(prev.activeSessionId) &&
            (isPendingSessionId(prev.activeSessionId) ||
              prev.streamingSessionId === prev.activeSessionId ||
              sessions.some((s) => s.id === prev.activeSessionId) ||
              movedTargetSessionIds.has(prev.activeSessionId) ||
              Boolean(prev.compactedSessionIds?.[prev.activeSessionId]));
          const nextActive = keepPrev
            ? prev.activeSessionId
            : (current?.id ?? prev.activeSessionId);
          return { ...prev, sessions, activeSessionId: nextActive };
        });
        return sessions;
      } catch {
        return [];
      }
    });
  }

  function mergeLoadedTurns(prevTurns, serverTurns) {
    if (!Array.isArray(prevTurns) || prevTurns.length === 0) return serverTurns;
    const prevById = new Map();
    for (const t of prevTurns) {
      if (t?.id) prevById.set(t.id, t);
    }
    const merged = serverTurns.map((st) => {
      if (!st?.id) return st;
      const pt = prevById.get(st.id);
      if (!pt) return st;
      if (pt.done && !st.done) return pt;
      if (
        !st.done &&
        ((pt.reply?.length ?? 0) > (st.reply?.length ?? 0) ||
          (pt.steps?.length ?? 0) > (st.steps?.length ?? 0) ||
          (pt.parts?.length ?? 0) > (st.parts?.length ?? 0))
      ) {
        return {
          ...st,
          reply: (pt.reply?.length ?? 0) >= (st.reply?.length ?? 0) ? pt.reply : st.reply,
          steps: (pt.steps?.length ?? 0) >= (st.steps?.length ?? 0) ? pt.steps : st.steps,
          parts: (pt.parts?.length ?? 0) >= (st.parts?.length ?? 0) ? pt.parts : st.parts,
          done: Boolean(pt.done || st.done),
        };
      }
      return st;
    });
    const seen = new Set(merged.map((t) => t?.id).filter(Boolean));
    for (const pt of prevTurns) {
      if (
        pt?.id &&
        !String(pt.id).startsWith("opt_") &&
        !seen.has(pt.id) &&
        (pt.done || Boolean(pt.reply) || (pt.steps?.length ?? 0) > 0 || (pt.parts?.length ?? 0) > 0)
      ) {
        merged.push(pt);
      }
    }
    return merged;
  }

  let optimisticSeq = 0;
  function nextOptimisticId() {
    optimisticSeq += 1;
    return `opt_${Date.now().toString(36)}_${optimisticSeq}`;
  }

  // The server's `turn` event carries no client-side id, so before the send response names the real
  // id only the text can pair it with an optimistic turn. Two pending turns with the same text are
  // ambiguous: leave both for sendMessage()/replyInbox() to settle by messageId.
  function findOptimisticTurnIndex(turns, userText) {
    if (typeof userText !== "string" || !userText) return -1;
    const isMatch = (t) => String(t?.id).startsWith("opt_") && !t.done && t.userText === userText;
    const idx = turns.findIndex(isMatch);
    return idx >= 0 && idx === turns.findLastIndex(isMatch) ? idx : -1;
  }

  function reconcileOptimisticTurn(
    nextDetails,
    {
      optimisticKey,
      optimisticId,
      optimisticTurn,
      sid,
      sentMsgId,
      wasHandled,
      isSlashContextCmd,
      fallbackTitle,
    },
  ) {
    if (isSlashContextCmd) return;
    if (
      optimisticKey &&
      nextDetails[optimisticKey] &&
      (optimisticKey !== sid || wasHandled || !sentMsgId)
    ) {
      const sentFrom = nextDetails[optimisticKey];
      nextDetails[optimisticKey] = {
        ...sentFrom,
        turns: (sentFrom.turns ?? []).filter((t) => t?.id !== optimisticId),
      };
    }
    if (wasHandled || !sentMsgId) {
      if (sid && sid !== optimisticKey && nextDetails[sid]) {
        const dest = nextDetails[sid];
        nextDetails[sid] = {
          ...dest,
          turns: (dest.turns ?? []).filter((t) => t?.id !== optimisticId),
        };
      }
      return;
    }
    // Settle the optimistic turn now so a slow post-send loadSession() never leaves a duplicate.
    const cur = nextDetails[sid] ?? {
      id: sid,
      title: fallbackTitle,
      updatedAt: new Date().toISOString(),
      current: true,
      turns: [],
    };
    const curTurns = cur.turns ?? [];
    const sentTurn = { ...optimisticTurn, id: sentMsgId };
    const hasReal = curTurns.some((t) => t?.id === sentMsgId);
    const shownId = hasReal ? sentMsgId : optimisticId;
    const kept = hasReal ? curTurns.filter((t) => t?.id !== optimisticId) : curTurns;
    nextDetails[sid] = {
      ...cur,
      turns: kept.some((t) => t?.id === shownId)
        ? kept.map((t) => (t?.id === shownId ? { ...sentTurn, ...t, id: sentMsgId } : t))
        : [...kept, sentTurn],
    };
  }

  function loadSession(sessionId, opts) {
    if (!sessionId || isPendingSessionId(sessionId)) return Promise.resolve(null);
    const key = opts?.beforeTurnId
      ? `session:${sessionId}:${opts.beforeTurnId}`
      : `session:${sessionId}`;
    return dedupeInFlight(key, async () => {
      try {
        const query =
          opts && (opts.limit !== undefined || opts.beforeTurnId !== undefined)
            ? {
                ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
                ...(opts.beforeTurnId !== undefined ? { beforeTurnId: opts.beforeTurnId } : {}),
              }
            : undefined;
        const res = await api.sessionGet(sessionId, query);
        const session = res?.session ?? res;
        if (session?.id) {
          update((prev) => {
            const prevDetail = prev.sessionDetails[session.id];
            const serverTurns = Array.isArray(session.turns) ? session.turns : [];
            const nextSession = prevDetail
              ? { ...session, turns: mergeLoadedTurns(prevDetail.turns, serverTurns) }
              : session;
            const prevHadPending = Boolean(prevDetail?.turns?.some((t) => t && !t.done));
            const nextTurnsList = Array.isArray(nextSession.turns) ? nextSession.turns : [];
            const nextHasPending = nextTurnsList.some((t) => t && !t.done);
            const clearStreaming =
              prev.streamingSessionId === session.id &&
              prevHadPending &&
              !nextHasPending &&
              nextTurnsList.some((t) => t?.done);
            return {
              ...prev,
              ...(clearStreaming ? { streamingSessionId: "" } : {}),
              sessionDetails: { ...prev.sessionDetails, [session.id]: nextSession },
            };
          });
        }
        return session;
      } catch {
        return null;
      }
    });
  }

  function refreshPermissions() {
    return dedupeInFlight("permissions", async () => {
      try {
        const res = await api.permissionsGet();
        update({
          permissions: {
            mode: res?.mode ?? "ask",
            reviewerProvider: res?.reviewerProvider ?? "",
            reviewerModel: res?.reviewerModel ?? "",
            reviewerEffort: res?.reviewerEffort ?? "low",
            asks: Array.isArray(res?.asks) ? res.asks : [],
            rules: Array.isArray(res?.rules) ? res.rules : [],
          },
        });
      } catch {
        // Keep prior permissions state on transient errors.
      }
    });
  }

  async function loadProviderModels(providerId, opts) {
    if (!providerId) return [];
    const force = Boolean(opts?.force);
    if (!force && Array.isArray(state.providerModelsById[providerId])) {
      return state.providerModelsById[providerId];
    }
    if (state.providerModelsLoading[providerId]) {
      return state.providerModelsById[providerId] ?? [];
    }
    update((prev) => ({
      ...prev,
      providerModelsLoading: { ...prev.providerModelsLoading, [providerId]: true },
    }));
    try {
      const ids = await api.listProviderModels(providerId);
      update((prev) => ({
        ...prev,
        providerModelsById: { ...prev.providerModelsById, [providerId]: ids },
        providerModelsLoading: { ...prev.providerModelsLoading, [providerId]: false },
      }));
      return ids;
    } catch {
      update((prev) => ({
        ...prev,
        providerModelsLoading: { ...prev.providerModelsLoading, [providerId]: false },
      }));
      return [];
    }
  }

  function refreshConfig(opts) {
    return dedupeInFlight("config", async () => {
      try {
        const [cfg, providers] = await Promise.all([
          api.configGet(),
          api.listProviders().catch(() => null),
        ]);
        const nextProviders = Array.isArray(providers) ? providers : state.providers;
        update({
          config: {
            providerId: cfg?.providerId ?? "",
            model: cfg?.model ?? "",
            effort: cfg?.effort ?? "default",
            instructions: cfg?.instructions ?? "",
            dailySpendCapUsd: cfg?.dailySpendCapUsd ?? null,
            soulOverride: cfg?.soulOverride ?? null,
            defaultSoul: typeof cfg?.defaultSoul === "string" ? cfg.defaultSoul : "",
            effectiveSoulSource:
              cfg?.effectiveSoulSource === "override" ||
              cfg?.effectiveSoulSource === "external_plugin"
                ? cfg.effectiveSoulSource
                : cfg?.soulOverride && String(cfg.soulOverride).trim()
                  ? "override"
                  : "default",
            idleCompactMinutes:
              typeof cfg?.idleCompactMinutes === "number" ? cfg.idleCompactMinutes : 30,
            idleCompactTokens:
              typeof cfg?.idleCompactTokens === "number" ? cfg.idleCompactTokens : 30000,
            autoBriefInbox: cfg?.autoBriefInbox !== undefined ? Boolean(cfg.autoBriefInbox) : true,
            autoBriefHome: cfg?.autoBriefHome !== undefined ? Boolean(cfg.autoBriefHome) : true,
            autoBriefEffort:
              cfg?.autoBriefEffort === "default" ||
              cfg?.autoBriefEffort === "low" ||
              cfg?.autoBriefEffort === "medium" ||
              cfg?.autoBriefEffort === "high"
                ? cfg.autoBriefEffort
                : "low",
            autoBriefKinds: Array.isArray(cfg?.autoBriefKinds) ? cfg.autoBriefKinds : [],
          },
          providers: nextProviders,
          ...(Array.isArray(providers) ? { providersLoaded: true } : {}),
        });
        if (opts?.loadModels !== false) {
          const activePid =
            cfg?.providerId ||
            nextProviders.find((p) => p.isDefault && p.enabled !== false)?.id ||
            nextProviders.find((p) => p.enabled !== false)?.id ||
            nextProviders[0]?.id ||
            "";
          if (activePid) {
            // Never block config readiness on remote providers.models discovery.
            void loadProviderModels(activePid);
          }
        }
      } catch {
        // Keep prior config on transient errors.
      }
    });
  }

  function refreshInbox(params) {
    const key = params ? `inbox:${JSON.stringify(params)}` : "inbox:default";
    return dedupeInFlight(key, async () => {
      try {
        const res = await api.inboxList(params ?? { filter: "all", limit: 100 });
        const items = Array.isArray(res?.items) ? res.items : [];
        const unreadCount =
          typeof res?.unreadCount === "number"
            ? res.unreadCount
            : items.filter((i) => i.unread && !i.archived && i.status === "open").length;
        update((prev) => ({
          ...prev,
          inbox: items,
          inboxLoaded: true,
          unreadCount,
          totalCount: typeof res?.totalCount === "number" ? res.totalCount : items.length,
          selectedInboxId:
            prev.selectedInboxId &&
            (items.some((i) => i.id === prev.selectedInboxId) ||
              Boolean(prev.inboxDetailsById?.[prev.selectedInboxId]))
              ? prev.selectedInboxId
              : (items[0]?.id ?? ""),
        }));
        return items;
      } catch {
        update({ inboxLoaded: true });
        return [];
      }
    });
  }

  function loadInboxDetail(itemId) {
    if (!itemId) return Promise.resolve(null);
    return dedupeInFlight(`inboxGet:${itemId}`, async () => {
      update((prev) => {
        const nextErr = { ...prev.inboxDetailErrorById };
        delete nextErr[itemId];
        return {
          ...prev,
          inboxDetailLoadingById: { ...prev.inboxDetailLoadingById, [itemId]: true },
          inboxDetailErrorById: nextErr,
        };
      });
      try {
        const res = await api.inboxGet(itemId);
        if (res && typeof res === "object") {
          const canonicalId = typeof res.item?.id === "string" ? res.item.id : "";
          update((prev) => {
            const nextLoading = { ...prev.inboxDetailLoadingById };
            delete nextLoading[itemId];
            const nextErr = { ...prev.inboxDetailErrorById };
            delete nextErr[itemId];
            if (canonicalId) {
              delete nextLoading[canonicalId];
              delete nextErr[canonicalId];
            }
            const nextDetails = {
              ...prev.inboxDetailsById,
              [itemId]: res,
              ...(canonicalId && canonicalId !== itemId ? { [canonicalId]: res } : {}),
            };
            return {
              ...prev,
              inboxDetailsById: nextDetails,
              inboxDetailLoadingById: nextLoading,
              inboxDetailErrorById: nextErr,
              ...(canonicalId
                ? {
                    inbox: prev.inbox.map((it) =>
                      it.id === canonicalId ? { ...it, ...res.item } : it,
                    ),
                  }
                : {}),
            };
          });
        } else {
          update((prev) => {
            const nextLoading = { ...prev.inboxDetailLoadingById };
            delete nextLoading[itemId];
            return { ...prev, inboxDetailLoadingById: nextLoading };
          });
        }
        return res;
      } catch (e) {
        update((prev) => {
          const nextLoading = { ...prev.inboxDetailLoadingById };
          delete nextLoading[itemId];
          return {
            ...prev,
            inboxDetailLoadingById: nextLoading,
            inboxDetailErrorById: {
              ...prev.inboxDetailErrorById,
              [itemId]: errMsg(e),
            },
          };
        });
        return null;
      }
    });
  }

  async function triggerInboxBriefingRefresh(itemId, opts) {
    if (!itemId) return null;
    update((prev) => ({
      ...prev,
      sendingError: "",
      inboxRefreshingById: { ...prev.inboxRefreshingById, [itemId]: true },
      inbox: prev.inbox.map((it) =>
        it.id === itemId
          ? {
              ...it,
              briefing: {
                ...(it.briefing ?? {}),
                status: "investigating",
                error: undefined,
              },
            }
          : it,
      ),
    }));
    try {
      const res = await api.inboxBriefingRefresh(itemId, opts ?? { force: true });
      const sid = typeof res?.sessionId === "string" ? res.sessionId : "";
      if (sid) {
        update((prev) => ({
          ...prev,
          inbox: prev.inbox.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  sessionId: it.sessionId || sid,
                  briefing: {
                    ...(it.briefing ?? {}),
                    status: res?.status || "investigating",
                    sessionId: sid,
                  },
                }
              : it,
          ),
        }));
        if (getState().selectedInboxId === itemId) {
          connectStream(sid);
          void loadSession(sid);
        }
      }
      await Promise.all([refreshInbox(), loadInboxDetail(itemId)]);
      return res;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      await refreshInbox();
      return null;
    } finally {
      update((prev) => {
        const next = { ...prev.inboxRefreshingById };
        delete next[itemId];
        return { ...prev, inboxRefreshingById: next };
      });
    }
  }

  async function stopInboxBriefing(itemId) {
    const cur = getState();
    const item =
      cur.inbox.find((i) => i.id === itemId) ?? cur.inboxDetailsById?.[itemId]?.item ?? null;
    const sid = item?.sessionId || item?.briefing?.sessionId || "";
    if (sid) {
      await stopTurn(sid);
    }
    await Promise.all([refreshInbox(), loadInboxDetail(itemId)]);
  }

  function refreshMemories(query) {
    const key = query ? `memories:${query}` : "memories:default";
    return dedupeInFlight(key, async () => {
      try {
        const res = await api.memoriesList(query ? { query, limit: 100 } : { limit: 100 });
        update({ memories: Array.isArray(res?.memories) ? res.memories : [] });
      } catch {
        // Ignore transient errors.
      }
    });
  }

  function refreshLibrary() {
    return dedupeInFlight("library", async () => {
      try {
        const res = await api.libraryList({ limit: 100 });
        update({ library: Array.isArray(res?.items) ? res.items : [] });
      } catch {
        // Ignore transient errors.
      }
    });
  }

  function refreshBotPlugins() {
    return dedupeInFlight("botPlugins", async () => {
      try {
        const res = await api.botPluginsList();
        update({ botPlugins: Array.isArray(res?.plugins) ? res.plugins : [] });
      } catch {
        // Ignore transient errors.
      }
    });
  }

  /**
   * Lightweight non-Thermy boot (Decision 3A): runs ONLY 1 fast `thermy.status` request (< 50 ms)
   * so Inbox unread count & guided-slot readiness resolve immediately with 0 SSE sockets and 0
   * heavy briefing/session/model/plugin requests on non-Thermy tabs.
   */
  function bootLight() {
    return dedupeInFlight("bootLight", async () => {
      await refreshStatus();
      update({ booted: true });
    });
  }

  /**
   * Lazily activates Thermy SSE and ensures status is hydrated when any Thermy surface mounts or
   * the corner popover opens. Idempotent across repeated calls.
   */
  function ensureActive(opts) {
    if (disposed) return Promise.resolve();
    const targetSid = opts?.sessionId ?? getState().activeSessionId ?? "";
    connectStream(targetSid);
    return bootLight();
  }

  /**
   * Surface-scoped lazy hydration with in-flight deduplication. Never blocks on `providers.models`
   * or the 8 s `listBotPlugins` call, and never fetches `library`/`memories` until needed.
   */
  async function ensureSurface(surface) {
    if (disposed) return;
    if (surface === "home") {
      void ensureActive();
      await Promise.all([refreshBriefing(), refreshSessions(), refreshInbox()]);
      return;
    }
    if (surface === "inbox") {
      void ensureActive();
      await Promise.all([refreshInbox(), refreshPermissions()]);
      return;
    }
    if (surface === "workbench") {
      await ensureActive();
      await Promise.all([
        refreshSessions(),
        refreshPermissions(),
        refreshConfig({ loadModels: false }),
      ]);
      // Fire slow bot-plugins discovery asynchronously in the background for `$` skill hints.
      void refreshBotPlugins();
      const sid = getState().activeSessionId;
      if (sid) {
        connectStream(sid);
        if (!getState().sessionDetails?.[sid]) {
          void loadSession(sid);
        }
      }
      return;
    }
    if (surface === "corner") {
      void ensureActive();
      await Promise.all([refreshPermissions(), refreshConfig({ loadModels: false })]);
      void refreshBotPlugins();
      return;
    }
    if (surface === "setup") {
      void ensureActive();
      await Promise.all([
        refreshConfig({ loadModels: true }),
        refreshPermissions(),
        refreshMemories(),
      ]);
      void refreshBotPlugins();
      return;
    }
    if (surface === "guided") {
      void ensureActive();
      await Promise.all([refreshPermissions(), refreshConfig({ loadModels: false })]);
      return;
    }
    await ensureActive();
  }

  async function bootstrap() {
    await Promise.all([
      refreshStatus(),
      refreshBriefing(),
      refreshSessions(),
      refreshPermissions(),
      refreshConfig({ loadModels: false }),
      refreshInbox(),
    ]);
    update({ booted: true });
    // Never block boot on slow bot-plugins discovery (up to 8 s on cold seed).
    void refreshBotPlugins();
    const sid = getState().activeSessionId;
    if (sid) {
      await loadSession(sid);
      connectStream(sid);
    } else {
      connectStream("");
    }
  }

  function closeStream() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (streamSource) {
      try {
        streamSource.close();
      } catch {
        // Ignore close errors.
      }
      streamSource = null;
    }
    streamSessionId = null;
  }

  async function waitForUiSettle(maxMs = 600) {
    const nextFrame = () =>
      new Promise((resolve) => {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => resolve());
        } else {
          setTimeout(resolve, 0);
        }
      });
    await nextFrame();
    await nextFrame();

    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const target = document.querySelector("main") ?? document.body;
    if (!target) return;
    const clampedMax = Math.min(800, Math.max(0, maxMs));
    await new Promise((resolve) => {
      let settled = false;
      let quietTimer = null;
      let maxTimer = null;
      let observer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (maxTimer) clearTimeout(maxTimer);
        try {
          observer?.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        resolve();
      };
      const bumpQuiet = () => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, 120);
      };
      try {
        observer = new MutationObserver(() => bumpQuiet());
        observer.observe(target, { childList: true, subtree: true, characterData: true });
      } catch {
        finish();
        return;
      }
      bumpQuiet();
      maxTimer = setTimeout(finish, clampedMax);
    });
  }

  async function handleUiCommand(payload) {
    const commandId = typeof payload?.commandId === "string" ? payload.commandId.trim() : "";
    if (!commandId) return;
    if (payload.clientId && payload.clientId !== clientId) return;

    const cmd = payload.command;
    let navResult;
    if (cmd && typeof cmd === "object" && cmd.kind === "campaign_setup.apply_draft") {
      const patch = cmd.patch;
      if (
        !patch ||
        typeof patch !== "object" ||
        typeof patch.yaml !== "string" ||
        !patch.yaml.trim()
      ) {
        navResult = {
          ok: false,
          error: "Invalid campaign_setup.apply_draft patch payload.",
          view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
        };
      } else if (typeof guidedDraftHandler !== "function") {
        navResult = {
          ok: false,
          error: "Campaign Setup studio is not mounted in this browser tab.",
          view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
        };
      } else {
        try {
          guidedDraftHandler(patch);
          navResult = {
            ok: true,
            view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
          };
        } catch (err) {
          navResult = {
            ok: false,
            error: errMsg(err),
            view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
          };
        }
      }
    } else if (cmd && typeof cmd === "object" && cmd.kind === "campaign_setup.open") {
      try {
        const targetHash = buildCampaignSetupHash(cmd);
        try {
          cornerCloser?.();
        } catch {
          // Ignore corner close errors during route transition.
        }
        if (typeof rt?.navigate === "function") {
          rt.navigate(targetHash);
        } else if (typeof window !== "undefined" && window.location) {
          window.location.hash = targetHash;
        }
        navResult = {
          ok: true,
          view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
        };
      } catch (err) {
        navResult = {
          ok: false,
          error: errMsg(err),
          view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
        };
      }
    } else if (typeof rt?.dispatchUiNavigation !== "function") {
      navResult = {
        ok: false,
        error: "UI navigation bridge is unavailable.",
        view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
      };
    } else {
      try {
        navResult = rt.dispatchUiNavigation(cmd);
      } catch (err) {
        navResult = {
          ok: false,
          error: errMsg(err),
          view: typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
        };
      }
    }

    if (navResult?.ok) {
      await waitForUiSettle(600);
    }

    const latestView = sanitizeUiViewForThermy(
      typeof rt?.getUiView === "function" ? rt.getUiView() : navResult?.view,
    );
    const snap = captureActiveScreenSnapshot();
    try {
      await api.uiCommandResult({
        commandId,
        clientId,
        ok: Boolean(navResult?.ok),
        ...(navResult?.error ? { error: String(navResult.error) } : {}),
        ...(latestView && typeof latestView === "object" ? { view: latestView } : {}),
        ...(snap.screenSummary ? { visibleSummary: snap.screenSummary } : {}),
      });
    } catch {
      // Ignore transport errors after command execution.
    }
  }

  async function pushUiContextNow(opts) {
    if (disposed || typeof rt?.getUiView !== "function") return false;
    const view = sanitizeUiViewForThermy(rt.getUiView());
    if (!view || typeof view !== "object") return false;
    const snap = captureActiveScreenSnapshot();
    const payload = {
      clientId,
      view,
      ...(snap.screenSummary ? { visibleSummary: snap.screenSummary } : {}),
    };
    const hash = JSON.stringify(payload);
    if (!opts?.force && hash === lastUiContextHash) return false;
    lastUiContextHash = hash;
    try {
      await api.uiContextPush(payload);
      return true;
    } catch {
      lastUiContextHash = "";
      return false;
    }
  }

  function scheduleUiContextPush(delayMs = 250) {
    if (disposed) return;
    if (uiContextTimer) clearTimeout(uiContextTimer);
    uiContextTimer = setTimeout(() => {
      uiContextTimer = null;
      void pushUiContextNow();
    }, delayMs);
  }

  function cancelUiContextPush() {
    if (uiContextTimer) {
      clearTimeout(uiContextTimer);
      uiContextTimer = null;
    }
  }

  function applySessionMoved(payload) {
    const fromId = String(payload?.fromSessionId ?? payload?.oldSessionId ?? "").trim();
    const toId = String(payload?.toSessionId ?? payload?.sessionId ?? "").trim();
    if (!toId) return;
    const scopeKind = payload?.scopeKind || "general";
    const scopeId = payload?.scopeId || "";
    const reason = String(payload?.reason || "compacted");
    const isCompaction = reason !== "fresh" && reason !== "clear" && reason !== "ulid_renew";
    const prevStreamSid = streamSessionId;
    const prevActive = state.activeSessionId;
    const prevGuided = state.guidedSessionId;
    const prevGuidedScopeId = state.guidedScopeId;
    const prevOverlay = state.overlaySessionId;
    const prevMatchesInbox = state.inbox.some(
      (item) =>
        (fromId && item.sessionId === fromId) ||
        (scopeKind === "inbox" && Boolean(scopeId) && item.id === scopeId),
    );
    if (fromId && fromId !== toId) {
      supersededSessionIds.add(fromId);
    }
    movedTargetSessionIds.add(toId);

    update((prev) => {
      const matchesActive =
        (fromId && prev.activeSessionId === fromId) ||
        (!fromId && scopeKind === "general" && Boolean(prev.activeSessionId));
      const matchesGuided =
        Boolean(fromId && prev.guidedSessionId === fromId) ||
        (scopeKind === "page" && Boolean(scopeId) && prev.guidedScopeId === scopeId);
      const matchesOverlay =
        (fromId && prev.overlaySessionId === fromId) ||
        (!fromId && prev.overlayScopeKind === scopeKind && prev.overlayScopeId === scopeId);
      const matchesInbox = prev.inbox.some(
        (item) =>
          (fromId && item.sessionId === fromId) ||
          (scopeKind === "inbox" && Boolean(scopeId) && item.id === scopeId),
      );
      const nextInbox = matchesInbox
        ? prev.inbox.map((item) =>
            (fromId && item.sessionId === fromId) ||
            (scopeKind === "inbox" && Boolean(scopeId) && item.id === scopeId)
              ? { ...item, sessionId: toId }
              : item,
          )
        : prev.inbox;
      const nextDetails = { ...prev.sessionDetails };
      if (!nextDetails[toId]) {
        const oldDetail = fromId ? prev.sessionDetails[fromId] : null;
        nextDetails[toId] = {
          id: toId,
          title: oldDetail?.title ?? "Current chat",
          updatedAt: new Date().toISOString(),
          current: true,
          ...(scopeKind ? { scopeKind } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(fromId && isCompaction ? { compactedFrom: fromId } : {}),
          turns: [],
        };
      }
      return {
        ...prev,
        ...(matchesActive ? { activeSessionId: toId } : {}),
        ...(matchesGuided ? { guidedSessionId: toId } : {}),
        ...(matchesOverlay ? { overlaySessionId: toId } : {}),
        ...(matchesInbox ? { inbox: nextInbox } : {}),
        ...(fromId && fromId !== toId && prev.streamingSessionId === fromId
          ? { streamingSessionId: "" }
          : {}),
        ...(isCompaction
          ? {
              compactedSessionIds: {
                ...prev.compactedSessionIds,
                [toId]: { fromSessionId: fromId, reason, at: Date.now() },
              },
            }
          : {}),
        sessionDetails: nextDetails,
      };
    });

    if (
      !fromId ||
      prevStreamSid === fromId ||
      prevActive === fromId ||
      prevGuided === fromId ||
      (scopeKind === "page" && Boolean(scopeId) && prevGuidedScopeId === scopeId) ||
      prevOverlay === fromId ||
      prevMatchesInbox
    ) {
      connectStream(toId);
    }
    void refreshSessions();
    void loadSession(toId);
  }

  function flushPendingDeltas() {
    if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(deltaRafId);
    }
    deltaRafId = null;
    if (pendingDeltas.size === 0) return;
    const batch = Array.from(pendingDeltas.values());
    pendingDeltas.clear();
    update((prev) => {
      let nextDetails = prev.sessionDetails;
      let nextStreamingSid = prev.streamingSessionId;
      for (const item of batch) {
        const { sid, turnId, chunk } = item;
        if (!sid || !chunk) continue;
        const cur = nextDetails[sid] ?? {
          id: sid,
          title: "Current chat",
          updatedAt: new Date().toISOString(),
          current: true,
          turns: [],
        };
        const turns = [...(cur.turns ?? [])];
        const idx = findTurnIndexForStreamEvent(turns, turnId);
        if (idx < 0) {
          turns.push({
            id: turnId || `turn_${Date.now()}`,
            parts: [{ type: "text", text: chunk }],
            reply: chunk,
            done: false,
          });
        } else {
          const prevTurn = turns[idx];
          const prevParts = Array.isArray(prevTurn.parts)
            ? [...prevTurn.parts]
            : [
                ...(prevTurn.steps ?? []),
                ...(prevTurn.reply ? [{ type: "text", text: prevTurn.reply }] : []),
              ];
          const lastPart = prevParts[prevParts.length - 1];
          const continuingText = lastPart?.type === "text";
          if (continuingText) {
            prevParts[prevParts.length - 1] = {
              ...lastPart,
              text: `${lastPart.text ?? ""}${chunk}`,
            };
          } else {
            prevParts.push({ type: "text", text: chunk });
          }
          const sep = continuingText || !prevTurn.reply ? "" : "\n\n";
          turns[idx] = {
            ...prevTurn,
            ...(turnId && String(prevTurn.id).startsWith("opt_") ? { id: turnId } : {}),
            parts: prevParts,
            reply: `${prevTurn.reply ?? ""}${sep}${chunk}`,
            done: false,
          };
        }
        if (nextDetails === prev.sessionDetails) nextDetails = { ...prev.sessionDetails };
        nextDetails[sid] = { ...cur, turns };
        nextStreamingSid = sid;
      }
      if (nextDetails === prev.sessionDetails && nextStreamingSid === prev.streamingSessionId) {
        return prev;
      }
      return {
        ...prev,
        streamingSessionId: nextStreamingSid,
        sessionDetails: nextDetails,
      };
    });
  }

  function scheduleDeltaFlush() {
    if (disposed) return;
    if (typeof document !== "undefined" && document.hidden === true) {
      // Pause React delta flushes while background tab is hidden; flush on visibilitychange or turn end.
      return;
    }
    if (deltaRafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      deltaRafId = requestAnimationFrame(() => {
        deltaRafId = null;
        flushPendingDeltas();
      });
    } else {
      flushPendingDeltas();
    }
  }

  function schedulePostTurnRefresh(sid) {
    const key = sid || "__default__";
    const nowMs = Date.now();
    const prevAt = lastPostTurnRefreshAt.get(key) ?? 0;
    if (nowMs - prevAt < POST_TURN_REFRESH_COALESCE_MS) return;
    lastPostTurnRefreshAt.set(key, nowMs);
    void refreshSessions();
    void refreshPermissions();
  }

  function ensureVisibilityHandler() {
    if (visibilityListener || typeof document === "undefined") return;
    visibilityListener = () => {
      if (disposed) return;
      if (document.hidden === true) {
        if (sseActivated && streamSource && !hiddenPauseTimer) {
          hiddenPauseTimer = setTimeout(() => {
            hiddenPauseTimer = null;
            if (
              !disposed &&
              typeof document !== "undefined" &&
              document.hidden === true &&
              streamSource
            ) {
              pausedForHidden = true;
              needsReconnectSync = true;
              closeStream();
            }
          }, SSE_HIDDEN_PAUSE_MS);
        }
      } else {
        if (hiddenPauseTimer) {
          clearTimeout(hiddenPauseTimer);
          hiddenPauseTimer = null;
        }
        flushPendingDeltas();
        const targetSid =
          lastDesiredStreamSessionId || getState().streamingSessionId || getState().activeSessionId;
        if (pausedForHidden && sseActivated && !streamSource) {
          pausedForHidden = false;
          connectStream(targetSid);
          if (targetSid && !isPendingSessionId(targetSid)) {
            void loadSession(targetSid);
          }
        } else if (
          getState().streamingSessionId &&
          !isPendingSessionId(getState().streamingSessionId)
        ) {
          // Catch up any turn updates missed while background tab was throttled or device slept.
          void loadSession(getState().streamingSessionId);
        }
      }
    };
    document.addEventListener("visibilitychange", visibilityListener);
  }

  function findTurnIndexForStreamEvent(turns, turnId) {
    if (turnId) {
      const exact = turns.findIndex((t) => t?.id === turnId);
      if (exact >= 0) return exact;
      const optIndices = [];
      for (let i = 0; i < turns.length; i += 1) {
        if (String(turns[i]?.id).startsWith("opt_") && !turns[i]?.done) {
          optIndices.push(i);
        }
      }
      if (optIndices.length === 1) return optIndices[0];
      return -1;
    }
    return turns.length - 1;
  }

  function handleStreamEvent(eventName, payload) {
    if (!payload || typeof payload !== "object") return;
    if (eventName === "ready") {
      const sid =
        (typeof payload.sessionId === "string" && payload.sessionId) ||
        lastDesiredStreamSessionId ||
        getState().streamingSessionId ||
        getState().activeSessionId;
      const shouldSync =
        Boolean(sid) &&
        !isPendingSessionId(sid) &&
        (needsReconnectSync || getState().streamingSessionId === sid);
      if (shouldSync) {
        needsReconnectSync = false;
        void loadSession(sid);
      }
      return;
    }
    if (eventName === "ui_command") {
      void handleUiCommand(payload);
      return;
    }
    if (eventName === "session_moved") {
      flushPendingDeltas();
      applySessionMoved(payload);
      return;
    }
    if (eventName === "briefing") {
      const nextStatus = typeof payload.status === "string" ? payload.status : "";
      if (nextStatus === "updating") {
        update((prev) => ({
          ...prev,
          briefing: prev.briefing ? { ...prev.briefing, status: "updating" } : prev.briefing,
        }));
      }
      void refreshBriefing();
      return;
    }
    if (eventName === "inbox") {
      const itemId = typeof payload.itemId === "string" ? payload.itemId : "";
      const sid = typeof payload.sessionId === "string" ? payload.sessionId : "";
      const nextStatus = typeof payload.status === "string" ? payload.status : "";
      if (itemId && (nextStatus || sid)) {
        update((prev) => ({
          ...prev,
          inbox: prev.inbox.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  ...(sid && !it.sessionId ? { sessionId: sid } : {}),
                  ...(nextStatus
                    ? {
                        briefing: {
                          ...(it.briefing ?? {}),
                          status: nextStatus,
                          ...(sid ? { sessionId: sid } : {}),
                          ...(payload.updatedAt ? { updatedAt: String(payload.updatedAt) } : {}),
                        },
                      }
                    : {}),
                }
              : it,
          ),
        }));
      }
      void refreshInbox();
      if (itemId && state.selectedInboxId === itemId) {
        void loadInboxDetail(itemId);
        if (sid) {
          connectStream(sid);
          void loadSession(sid);
        }
      }
      return;
    }
    if (eventName === "status") {
      update((prev) => ({
        ...prev,
        status: { ...(prev.status ?? {}), ...payload },
        unreadCount:
          typeof payload.unreadInboxCount === "number"
            ? payload.unreadInboxCount
            : prev.unreadCount,
      }));
      return;
    }
    if (eventName === "permission") {
      const ask = payload.ask ?? payload;
      if (ask?.id) {
        update((prev) => {
          const existing = prev.permissions.asks.filter((a) => a.id !== ask.id);
          const nextAsks =
            ask.state === "open" || !ask.state
              ? [...existing, { ...ask, state: "open" }]
              : existing;
          return { ...prev, permissions: { ...prev.permissions, asks: nextAsks } };
        });
      } else {
        void refreshPermissions();
      }
      return;
    }
    if (eventName === "turn") {
      flushPendingDeltas();
      const sid = payload.sessionId ?? state.activeSessionId;
      const turn = payload.turn ?? payload;
      if (!sid || isPendingSessionId(sid) || !turn?.id) return;
      update((prev) => {
        const cur = prev.sessionDetails[sid] ?? {
          id: sid,
          title: "Current chat",
          updatedAt: new Date().toISOString(),
          current: true,
          turns: [],
        };
        const sameIdIdx = (cur.turns ?? []).findIndex((t) => t.id === turn.id);
        const idx =
          sameIdIdx >= 0 ? sameIdIdx : findOptimisticTurnIndex(cur.turns ?? [], turn.userText);
        const nextTurns =
          idx >= 0
            ? cur.turns.map((t, i) => (i === idx ? { ...t, ...turn } : t))
            : [...(cur.turns ?? []), turn];
        return {
          ...prev,
          streamingSessionId: turn.done
            ? prev.streamingSessionId === sid
              ? ""
              : prev.streamingSessionId
            : sid,
          sessionDetails: {
            ...prev.sessionDetails,
            [sid]: { ...cur, turns: nextTurns, updatedAt: new Date().toISOString() },
          },
        };
      });
      if (turn.done) {
        schedulePostTurnRefresh(sid);
      }
      return;
    }
    if (eventName === "delta") {
      const sid = payload.sessionId ?? state.activeSessionId;
      const turnId = payload.turnId ?? payload.messageId ?? "";
      const chunk = typeof payload.delta === "string" ? payload.delta : (payload.text ?? "");
      if (!sid || isPendingSessionId(sid) || !chunk) return;
      const key = `${sid}\0${turnId || "__last__"}`;
      const prev = pendingDeltas.get(key);
      if (prev) {
        prev.chunk += chunk;
      } else {
        pendingDeltas.set(key, { sid, turnId, chunk });
      }
      scheduleDeltaFlush();
      return;
    }
    if (eventName === "step") {
      flushPendingDeltas();
      const sid = payload.sessionId ?? state.activeSessionId;
      const turnId = payload.turnId ?? payload.messageId;
      const step = payload.step ?? payload;
      if (!sid || isPendingSessionId(sid) || !step) return;
      update((prev) => {
        const cur = prev.sessionDetails[sid] ?? {
          id: sid,
          title: "Current chat",
          updatedAt: new Date().toISOString(),
          current: true,
          turns: [],
        };
        const turns = [...(cur.turns ?? [])];
        const idx = findTurnIndexForStreamEvent(turns, turnId);
        if (idx < 0) {
          if (!turnId) return prev;
          turns.push({
            id: turnId,
            steps: [step],
            parts: [step],
            reply: "",
            done: false,
          });
        } else {
          const t = turns[idx];
          const steps = [...(t.steps ?? [])];
          const sIdx = step.id ? steps.findIndex((s) => s.id === step.id) : -1;
          if (sIdx >= 0) steps[sIdx] = { ...steps[sIdx], ...step };
          else steps.push(step);
          const parts = Array.isArray(t.parts)
            ? [...t.parts]
            : [...(t.steps ?? []), ...(t.reply ? [{ type: "text", text: t.reply }] : [])];
          const pIdx = step.id
            ? parts.findIndex((p) => p.type === step.type && p.id === step.id)
            : -1;
          if (pIdx >= 0) parts[pIdx] = { ...parts[pIdx], ...step };
          else parts.push(step);
          turns[idx] = {
            ...t,
            ...(turnId && String(t.id).startsWith("opt_") ? { id: turnId } : {}),
            steps,
            parts,
          };
        }
        return {
          ...prev,
          streamingSessionId: prev.streamingSessionId || sid,
          sessionDetails: { ...prev.sessionDetails, [sid]: { ...cur, turns } },
        };
      });
      return;
    }
    if (eventName === "done" || eventName === "error") {
      flushPendingDeltas();
      const sid = payload.sessionId ?? state.activeSessionId;
      const turnId = payload.turnId ?? payload.messageId;
      const errText =
        eventName === "error" && typeof payload.error === "string" ? payload.error : "";
      if (!sid || isPendingSessionId(sid)) return;
      update((prev) => {
        const cur = prev.sessionDetails[sid];
        if (!cur) {
          return {
            ...prev,
            streamingSessionId: prev.streamingSessionId === sid ? "" : prev.streamingSessionId,
            ...(errText ? { sendingError: errText } : {}),
          };
        }
        const turns = [...(cur.turns ?? [])];
        const idx = findTurnIndexForStreamEvent(turns, turnId);
        if (idx >= 0) {
          turns[idx] = {
            ...turns[idx],
            ...(turnId && String(turns[idx]?.id).startsWith("opt_") ? { id: turnId } : {}),
            done: true,
            ...(errText ? { error: errText } : {}),
          };
        }
        return {
          ...prev,
          streamingSessionId: prev.streamingSessionId === sid ? "" : prev.streamingSessionId,
          ...(errText ? { sendingError: errText } : {}),
          sessionDetails: { ...prev.sessionDetails, [sid]: { ...cur, turns } },
        };
      });
      schedulePostTurnRefresh(sid);
    }
  }

  function connectStream(sessionId) {
    if (disposed || typeof EventSource === "undefined") return;
    sseActivated = true;
    ensureVisibilityHandler();
    const target = sessionId && !isPendingSessionId(sessionId) ? sessionId : "";
    lastDesiredStreamSessionId = target;
    if (typeof document !== "undefined" && document.hidden === true && pausedForHidden) return;
    if (streamSource && streamSessionId === target) return;
    closeStream();
    pausedForHidden = false;
    streamSessionId = target;
    const params = new URLSearchParams();
    if (target) params.set("sessionId", target);
    if (clientId) params.set("clientId", clientId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    try {
      const es = new EventSource(`/v1/plugins/thermy/stream${qs}`, { withCredentials: true });
      streamSource = es;
      for (const ev of [
        "ready",
        "turn",
        "delta",
        "step",
        "permission",
        "status",
        "done",
        "error",
        "session_moved",
        "ui_command",
        "inbox",
        "briefing",
      ]) {
        es.addEventListener(ev, (msg) => {
          try {
            const data = msg.data ? JSON.parse(msg.data) : {};
            handleStreamEvent(ev, data);
          } catch {
            // Ignore malformed SSE frames.
          }
        });
      }
      es.onerror = () => {
        if (disposed) return;
        needsReconnectSync = true;
        closeStream();
        reconnectTimer = setTimeout(() => {
          if (!disposed) {
            connectStream(lastDesiredStreamSessionId || getState().activeSessionId);
          }
        }, 4000);
      };
    } catch {
      // EventSource unavailable in non-browser environment.
    }
  }

  async function selectSession(sessionId) {
    update({ activeSessionId: sessionId, sendingError: "" });
    connectStream(sessionId);
    await loadSession(sessionId);
  }

  async function syncOverlayScope(scopeInput, opts) {
    const normalizeScopeKind = (raw) =>
      raw === "campaign" || raw === "page" || raw === "inbox" ? raw : "general";
    const scope =
      scopeInput && typeof scopeInput === "object" && scopeInput.scopeKind
        ? {
            scopeKind: normalizeScopeKind(scopeInput.scopeKind),
            scopeId: scopeInput.scopeId ? String(scopeInput.scopeId) : "",
            scopeKey:
              scopeInput.scopeKey ||
              `${normalizeScopeKind(scopeInput.scopeKind)}:${scopeInput.scopeId ? String(scopeInput.scopeId) : ""}`,
            runId: scopeInput.runId ? String(scopeInput.runId) : "",
            label: scopeInput.label ? String(scopeInput.label) : "General",
          }
        : resolveOverlayScope(
            scopeInput,
            typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
          );

    const currentScopeKey = `${state.overlayScopeKind}:${state.overlayScopeId}`;
    const overlayStreaming = Boolean(
      state.streamingSessionId &&
        (state.streamingSessionId === state.overlaySessionId ||
          state.streamingSessionId === "__overlay_pending__"),
    );

    if (
      !opts?.force &&
      overlayStreaming &&
      state.overlayLoadedScopeKey &&
      scope.scopeKey !== currentScopeKey
    ) {
      update({ pendingOverlayScope: scope });
      return { pinned: true, sessionId: state.overlaySessionId };
    }

    if (
      !opts?.force &&
      scope.scopeKey === currentScopeKey &&
      state.overlayLoadedScopeKey === scope.scopeKey
    ) {
      if (state.pendingOverlayScope) update({ pendingOverlayScope: null });
      return { pinned: false, sessionId: state.overlaySessionId };
    }

    const seq = ++overlaySyncSeq;
    // Clear stale overlaySessionId synchronously when moving to a different scope so the
    // popover never flashes or sends into the previous page/campaign/main chat while loading.
    if (scope.scopeKey !== currentScopeKey) {
      update((prev) => ({
        ...prev,
        overlayScopeKind: scope.scopeKind,
        overlayScopeId: scope.scopeId,
        overlayScopeLabel: scope.label,
        overlayRunId: scope.runId,
        overlaySessionId: "",
        overlayLoadedScopeKey: "",
        pendingOverlayScope: null,
        sendingError: "",
      }));
    }
    try {
      const isIsolated = scope.scopeKind !== "general" && Boolean(scope.scopeId);
      const query = isIsolated
        ? { scopeKind: scope.scopeKind, scopeId: scope.scopeId, limit: 10 }
        : { scopeKind: "general", limit: 10 };
      const res = await api.sessionsList(query);
      if (disposed || seq !== overlaySyncSeq) {
        return { pinned: false, sessionId: state.overlaySessionId };
      }
      const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
      const eligible = rawSessions.filter((s) => {
        if (!s || typeof s !== "object") return false;
        if (s.scopeKind && s.scopeKind !== scope.scopeKind) return false;
        if (
          isIsolated &&
          s.scopeId &&
          s.scopeId !== scope.scopeId &&
          !(scope.scopeKind === "campaign" && scope.runId && s.runId === scope.runId)
        ) {
          return false;
        }
        return true;
      });
      const active = eligible.find((s) => s.current) ?? eligible[0] ?? null;
      const nextSessionId = active?.id ?? "";
      update((prev) => ({
        ...prev,
        overlayScopeKind: scope.scopeKind,
        overlayScopeId: scope.scopeId,
        overlayScopeLabel: scope.label,
        overlayRunId: scope.runId,
        overlaySessionId: nextSessionId,
        overlayLoadedScopeKey: scope.scopeKey,
        pendingOverlayScope: null,
        sendingError: "",
      }));
      if (nextSessionId) {
        connectStream(nextSessionId);
        await loadSession(nextSessionId);
      } else {
        connectStream("");
      }
      return { pinned: false, sessionId: nextSessionId };
    } catch {
      if (seq === overlaySyncSeq) {
        update((prev) => ({
          ...prev,
          overlayScopeKind: scope.scopeKind,
          overlayScopeId: scope.scopeId,
          overlayScopeLabel: scope.label,
          overlayRunId: scope.runId,
          overlaySessionId: "",
          overlayLoadedScopeKey: scope.scopeKey,
          pendingOverlayScope: null,
        }));
      }
      return { pinned: false, sessionId: "" };
    }
  }

  async function applyPendingOverlayScope() {
    const pending = state.pendingOverlayScope;
    if (!pending) return null;
    return syncOverlayScope(pending, { force: true });
  }

  async function startFreshThread(opts) {
    const isOverlay = opts?.target === "overlay";
    const isGuided = opts?.target === "guided";
    const reqBody = {
      ...(opts?.title ? { title: opts.title } : {}),
      ...(opts?.inboxItemId ? { inboxItemId: opts.inboxItemId } : {}),
      ...(opts?.scopeKind ? { scopeKind: opts.scopeKind } : {}),
      ...(opts?.scopeId ? { scopeId: opts.scopeId } : {}),
      ...(opts?.runId ? { runId: opts.runId } : {}),
      ...(opts?.handoff ? { handoff: opts.handoff } : {}),
    };
    update({ sendingError: "" });
    try {
      const res = await api.newSession(reqBody);
      const sid = res?.sessionId;
      if (sid) {
        movedTargetSessionIds.add(sid);
        update((prev) => ({
          ...prev,
          ...(isOverlay
            ? {
                overlaySessionId: sid,
                ...(opts?.scopeKind ? { overlayScopeKind: opts.scopeKind } : {}),
                ...(opts?.scopeId !== undefined ? { overlayScopeId: opts.scopeId || "" } : {}),
                ...(opts?.runId !== undefined ? { overlayRunId: opts.runId || "" } : {}),
                ...(opts?.scopeKind
                  ? { overlayLoadedScopeKey: `${opts.scopeKind}:${opts.scopeId || ""}` }
                  : {}),
                pendingOverlayScope: null,
              }
            : isGuided
              ? { guidedSessionId: sid }
              : { activeSessionId: sid }),
          sessionDetails: {
            ...prev.sessionDetails,
            [sid]: {
              id: sid,
              title: res?.title ?? "Current chat",
              updatedAt: new Date().toISOString(),
              current: true,
              ...(opts?.scopeKind ? { scopeKind: opts.scopeKind } : {}),
              ...(opts?.scopeId ? { scopeId: opts.scopeId } : {}),
              ...(opts?.runId ? { runId: opts.runId } : {}),
              turns: [],
            },
          },
        }));
        connectStream(sid);
        await refreshSessions();
      }
      return sid;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return null;
    }
  }

  async function sendMessage(rawText, opts) {
    const text = String(rawText ?? "").trim();
    const rawFiles = Array.isArray(opts?.files) ? opts.files : [];
    const files = rawFiles.map(normalizeAttachment).filter(Boolean);
    const fileNames = files.map((f) => f.name);
    if (!text && files.length === 0) return null;

    const isOverlay = opts?.target === "overlay" || opts?.routeContext?.surface === "corner";
    const isGuided = opts?.target === "guided" || opts?.routeContext?.surface === "campaign_setup";
    const isSlashFresh = /^\/fresh(?:\s|$)/i.test(text);
    const isSlashCompact = /^\/compact(?:\s|$)/i.test(text);
    const isSlashClear = /^\/(?:clear|new)(?:\s|$)/i.test(text);
    const isSlashStop = /^\/stop(?:\s|$)/i.test(text);
    const isSlashContextCmd = isSlashFresh || isSlashCompact || isSlashClear || isSlashStop;
    const shouldStartFresh =
      Boolean(opts?.startFresh) && !isOverlay && !isGuided && !isSlashContextCmd;
    const previousActiveSessionId = isPendingSessionId(state.activeSessionId)
      ? ""
      : state.activeSessionId;

    update({ sendingError: "" });
    const overlayCurrentScopeKey = `${state.overlayScopeKind}:${state.overlayScopeId}`;
    const overlayRequestedScopeKey =
      opts?.scopeKind !== undefined
        ? `${opts.scopeKind}:${opts.scopeId ?? ""}`
        : overlayCurrentScopeKey;
    const rawTargetSessionId = shouldStartFresh
      ? ""
      : opts?.sessionId !== undefined
        ? opts.sessionId
        : isGuided
          ? state.guidedSessionId
          : isOverlay
            ? overlayRequestedScopeKey === overlayCurrentScopeKey
              ? state.overlaySessionId
              : ""
            : state.activeSessionId;
    const targetSessionId = isPendingSessionId(rawTargetSessionId) ? "" : rawTargetSessionId;
    const optimisticKey =
      targetSessionId ||
      (isGuided
        ? "__guided_pending__"
        : isOverlay
          ? "__overlay_pending__"
          : shouldStartFresh
            ? "__workbench_pending__"
            : "");
    const optimisticId = nextOptimisticId();

    const existingSessionMeta = targetSessionId
      ? (state.sessions.find((s) => s.id === targetSessionId) ??
        state.sessionDetails[targetSessionId])
      : null;
    const nextGuidedScopeId = () =>
      `campaign_setup:${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const guidedScopeId = isGuided
      ? opts?.scopeId || existingSessionMeta?.scopeId || state.guidedScopeId || nextGuidedScopeId()
      : "";
    if (isGuided && guidedScopeId && guidedScopeId !== state.guidedScopeId) {
      update({ guidedScopeId });
    }
    const resolvedScopeKind =
      opts?.scopeKind ??
      (isGuided ? "page" : isOverlay ? state.overlayScopeKind : existingSessionMeta?.scopeKind) ??
      "general";
    const resolvedScopeId =
      opts?.scopeId ??
      (isGuided
        ? guidedScopeId
        : isOverlay
          ? state.overlayScopeId
          : existingSessionMeta?.scopeId) ??
      "";

    const optimisticTurn = {
      id: optimisticId,
      userText: text || `Attached ${fileNames.join(", ")}`,
      ...(fileNames.length > 0 ? { files: fileNames } : {}),
      done: false,
    };

    if (optimisticKey && !isSlashContextCmd) {
      update((prev) => {
        const cur = shouldStartFresh
          ? {
              id: "",
              title: "New conversation",
              updatedAt: new Date().toISOString(),
              current: true,
              scopeKind: "general",
              turns: [],
            }
          : (prev.sessionDetails[optimisticKey] ?? {
              id: targetSessionId || "",
              title: isOverlay ? prev.overlayScopeLabel || "Current chat" : "Current chat",
              updatedAt: new Date().toISOString(),
              current: true,
              turns: [],
            });
        return {
          ...prev,
          ...(shouldStartFresh ? { activeSessionId: "__workbench_pending__" } : {}),
          streamingSessionId: optimisticKey,
          sessionDetails: {
            ...prev.sessionDetails,
            [optimisticKey]: {
              ...cur,
              turns: [...(cur.turns ?? []), optimisticTurn],
            },
          },
        };
      });
    } else if (optimisticKey && !isSlashStop) {
      update({ streamingSessionId: optimisticKey });
    }

    try {
      let resolvedTargetSessionId = targetSessionId;
      if (shouldStartFresh) {
        const created = await api.newSession({});
        if (created?.sessionId) {
          resolvedTargetSessionId = created.sessionId;
          movedTargetSessionIds.add(resolvedTargetSessionId);
          connectStream(resolvedTargetSessionId);
        }
      }
      const liveView = typeof rt?.getUiView === "function" ? rt.getUiView() : undefined;
      const captured = opts?.routeContext ? captureActiveScreenSnapshot() : null;
      const rawLabel = opts?.routeContext?.label?.trim();
      const viewObj = sanitizeUiViewForThermy(opts?.routeContext?.view ?? liveView);
      const effectiveRunId =
        opts?.routeContext?.runId ?? liveView?.run?.runId ?? liveView?.route?.runId;
      const effectiveCampaignId =
        opts?.routeContext?.campaignId ?? liveView?.run?.campaignId ?? liveView?.route?.campaignId;
      const inferredCampaignName =
        opts?.routeContext?.campaignName ||
        liveView?.run?.campaignName ||
        liveView?.route?.campaignName ||
        (effectiveRunId && rawLabel ? rawLabel.split(" · ")[0]?.trim() : undefined);
      const effectiveActiveTab = opts?.routeContext?.activeTab || captured?.activeTab;
      const effectiveScreenSummary = opts?.routeContext?.screenSummary || captured?.screenSummary;
      const routeCtx = opts?.routeContext
        ? {
            path: normalizeThermyRoutePath(opts.routeContext.hash || opts.routeContext.path, "#/"),
            ...(rawLabel ? { label: rawLabel.slice(0, 160) } : {}),
            ...(opts.routeContext.surface ? { surface: opts.routeContext.surface } : {}),
            ...(effectiveRunId ? { runId: String(effectiveRunId).slice(0, 128) } : {}),
            ...(effectiveCampaignId
              ? { campaignId: String(effectiveCampaignId).slice(0, 128) }
              : {}),
            ...(inferredCampaignName
              ? { campaignName: String(inferredCampaignName).slice(0, 160) }
              : {}),
            ...(opts.routeContext.machineId
              ? { machineId: String(opts.routeContext.machineId).slice(0, 128) }
              : {}),
            ...(effectiveActiveTab ? { activeTab: String(effectiveActiveTab).slice(0, 80) } : {}),
            ...(effectiveScreenSummary
              ? { screenSummary: String(effectiveScreenSummary).slice(0, 4500) }
              : {}),
            ...(viewObj && typeof viewObj === "object" ? { view: viewObj } : {}),
            ...(opts.routeContext.campaignSetup &&
            typeof opts.routeContext.campaignSetup === "object"
              ? { campaignSetup: opts.routeContext.campaignSetup }
              : {}),
          }
        : undefined;
      const res = await api.send({
        text: text || `Attached ${fileNames.join(", ")}`,
        ...(resolvedTargetSessionId ? { sessionId: resolvedTargetSessionId } : {}),
        ...(resolvedScopeKind ? { scopeKind: resolvedScopeKind } : {}),
        ...(resolvedScopeId ? { scopeId: String(resolvedScopeId).slice(0, 160) } : {}),
        ...(clientId ? { clientId: String(clientId).slice(0, 128) } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(routeCtx ? { routeContext: routeCtx } : {}),
      });
      const sid = res?.sessionId ?? resolvedTargetSessionId;
      const movedFrom = res?.movedFromSessionId;
      const wasHandled = Boolean(res?.handled);
      const sentMsgId = typeof res?.messageId === "string" ? res.messageId : "";
      if (sid) {
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (nextDetails.__overlay_pending__) {
            delete nextDetails.__overlay_pending__;
          }
          if (nextDetails.__guided_pending__) {
            delete nextDetails.__guided_pending__;
          }
          if (nextDetails.__workbench_pending__) {
            delete nextDetails.__workbench_pending__;
          }
          reconcileOptimisticTurn(nextDetails, {
            optimisticKey,
            optimisticId,
            optimisticTurn,
            sid,
            sentMsgId,
            wasHandled,
            isSlashContextCmd,
            fallbackTitle: isOverlay ? prev.overlayScopeLabel || "Current chat" : "Current chat",
          });
          return {
            ...prev,
            ...(isOverlay
              ? {
                  overlaySessionId: sid,
                  ...(resolvedScopeKind
                    ? { overlayLoadedScopeKey: `${resolvedScopeKind}:${resolvedScopeId}` }
                    : {}),
                }
              : isGuided
                ? {
                    guidedSessionId: sid,
                    ...(resolvedScopeId ? { guidedScopeId: resolvedScopeId } : {}),
                  }
                : shouldStartFresh
                  ? prev.activeSessionId === "__workbench_pending__" || !prev.activeSessionId
                    ? { activeSessionId: sid }
                    : {}
                  : { activeSessionId: sid }),
            ...(movedFrom && movedFrom !== sid && isSlashCompact
              ? {
                  compactedSessionIds: {
                    ...prev.compactedSessionIds,
                    [sid]: { fromSessionId: movedFrom, reason: "compact", at: Date.now() },
                  },
                }
              : {}),
            streamingSessionId: wasHandled
              ? prev.streamingSessionId === sid ||
                prev.streamingSessionId === "__overlay_pending__" ||
                prev.streamingSessionId === "__guided_pending__" ||
                prev.streamingSessionId === "__workbench_pending__"
                ? ""
                : prev.streamingSessionId
              : sid,
            sessionDetails: nextDetails,
          };
        });
        connectStream(sid);
        const [loaded] = await Promise.all([
          loadSession(sid),
          refreshSessions(),
          refreshPermissions(),
        ]);
        const loadedTurns = Array.isArray(loaded?.turns) ? loaded.turns : [];
        const matchedTurn = sentMsgId
          ? loadedTurns.find((t) => t && t.id === sentMsgId)
          : undefined;
        const anyPendingInLoaded = loadedTurns.some((t) => t && !t.done);
        // On real async fxbot turns, GET /sessions/:id can race ahead of turn_start and return
        // turns without res.messageId yet — keep streamingSessionId active and preserve optimistic
        // turn until SSE turn/delta/done arrives instead of prematurely clearing Stop & overlay pin.
        const stillStreaming =
          !wasHandled &&
          (anyPendingInLoaded ||
            (Boolean(sentMsgId) && !matchedTurn) ||
            Boolean(matchedTurn && !matchedTurn.done));
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (stillStreaming && !isSlashContextCmd && sentMsgId && !matchedTurn) {
            const cur = nextDetails[sid] ?? {
              id: sid,
              title: isOverlay ? prev.overlayScopeLabel || "Current chat" : "Current chat",
              updatedAt: new Date().toISOString(),
              current: true,
              turns: [],
            };
            const curTurns = Array.isArray(cur.turns) ? cur.turns : [];
            if (!curTurns.some((t) => t && t.id === sentMsgId)) {
              nextDetails[sid] = {
                ...cur,
                turns: [...curTurns, { ...optimisticTurn, id: sentMsgId }],
              };
            }
          }
          return {
            ...prev,
            streamingSessionId: stillStreaming
              ? sid
              : prev.streamingSessionId === sid ||
                  prev.streamingSessionId === "__overlay_pending__" ||
                  prev.streamingSessionId === "__guided_pending__" ||
                  prev.streamingSessionId === "__workbench_pending__"
                ? ""
                : prev.streamingSessionId,
            sessionDetails: nextDetails,
          };
        });
      } else {
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (nextDetails.__overlay_pending__) delete nextDetails.__overlay_pending__;
          if (nextDetails.__guided_pending__) delete nextDetails.__guided_pending__;
          if (nextDetails.__workbench_pending__) delete nextDetails.__workbench_pending__;
          if (!isSlashContextCmd && targetSessionId && nextDetails[targetSessionId]) {
            const cur = nextDetails[targetSessionId];
            nextDetails[targetSessionId] = {
              ...cur,
              turns: (cur.turns ?? []).filter((t) => t?.id !== optimisticId),
            };
          }
          return {
            ...prev,
            ...(prev.activeSessionId === "__workbench_pending__"
              ? { activeSessionId: previousActiveSessionId || prev.sessions[0]?.id || "" }
              : {}),
            streamingSessionId:
              prev.streamingSessionId === "__overlay_pending__" ||
              prev.streamingSessionId === "__guided_pending__" ||
              prev.streamingSessionId === "__workbench_pending__" ||
              prev.streamingSessionId === targetSessionId
                ? ""
                : prev.streamingSessionId,
            sessionDetails: nextDetails,
          };
        });
      }
      return res;
    } catch (e) {
      const errorText = errMsg(e);
      update((prev) => {
        const nextDetails = { ...prev.sessionDetails };
        if (nextDetails.__overlay_pending__) delete nextDetails.__overlay_pending__;
        if (nextDetails.__guided_pending__) delete nextDetails.__guided_pending__;
        if (nextDetails.__workbench_pending__) delete nextDetails.__workbench_pending__;
        if (!isSlashContextCmd && targetSessionId && nextDetails[targetSessionId]) {
          const cur = nextDetails[targetSessionId];
          nextDetails[targetSessionId] = {
            ...cur,
            turns: (cur.turns ?? []).map((t) =>
              t?.id === optimisticId ? { ...t, done: true, error: errorText } : t,
            ),
          };
        }
        return {
          ...prev,
          ...(prev.activeSessionId === "__workbench_pending__"
            ? { activeSessionId: previousActiveSessionId || prev.sessions[0]?.id || "" }
            : {}),
          sendingError: errorText,
          streamingSessionId: "",
          sessionDetails: nextDetails,
        };
      });
      return null;
    }
  }

  async function stopTurn(sessionId) {
    const rawSid = sessionId !== undefined ? sessionId : state.activeSessionId;
    const sid = rawSid && !isPendingSessionId(rawSid) ? rawSid : "";
    try {
      await api.stop(sid ? { sessionId: sid } : {});
    } catch {
      // Ignore stop errors.
    }
    update({ streamingSessionId: "" });
  }

  async function resolveAsk(askId, answer, note) {
    try {
      const targetAsk = (state.permissions?.asks ?? []).find((a) => a && a.id === askId);
      const sessionsToReload = [
        ...new Set(
          [
            state.activeSessionId,
            state.overlaySessionId,
            state.guidedSessionId,
            targetAsk?.sessionId,
          ].filter((id) => typeof id === "string" && id.length > 0 && !isPendingSessionId(id)),
        ),
      ];
      await api.permissionsResolve(askId, answer, note);
      await Promise.all([
        refreshPermissions(),
        ...sessionsToReload.map((sid) => loadSession(sid)),
        refreshInbox(),
      ]);
    } catch (e) {
      update({ sendingError: errMsg(e) });
    }
  }

  async function setPermissionMode(patch) {
    try {
      const res = await api.permissionsSetMode(patch);
      update((prev) => ({
        ...prev,
        permissions: {
          ...prev.permissions,
          mode: res?.mode ?? patch.mode ?? prev.permissions.mode,
          reviewerProvider: res?.reviewerProvider ?? prev.permissions.reviewerProvider,
          reviewerModel: res?.reviewerModel ?? prev.permissions.reviewerModel,
          reviewerEffort: res?.reviewerEffort ?? prev.permissions.reviewerEffort,
        },
      }));
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function deletePermissionRule(ruleId) {
    try {
      await api.permissionsRuleDelete(ruleId);
      await refreshPermissions();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function updateConfig(patch) {
    try {
      const res = await api.configUpdate(patch);
      update((prev) => {
        const merged = { ...prev.config, ...patch, ...(res ?? {}) };
        if (patch.soulOverride !== undefined && res?.effectiveSoulSource === undefined) {
          const hasOverride =
            typeof merged.soulOverride === "string" && merged.soulOverride.trim().length > 0;
          merged.effectiveSoulSource =
            prev.config?.effectiveSoulSource === "external_plugin"
              ? "external_plugin"
              : hasOverride
                ? "override"
                : "default";
        }
        return { ...prev, config: merged };
      });
      await refreshStatus();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function updateInboxItems(ids, patch) {
    const list = Array.from(ids);
    if (list.length === 0) return;
    const applyItemPatch = (item) => ({
      ...item,
      ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
      ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
      ...(patch.archived !== undefined
        ? { archived: patch.archived, unread: patch.archived ? false : item.unread }
        : {}),
    });
    // Optimistic update
    const idSet = new Set(list);
    update((prev) => {
      const nextInbox = prev.inbox.map((item) =>
        idSet.has(item.id) ? applyItemPatch(item) : item,
      );
      let nextDetails = prev.inboxDetailsById;
      for (const id of list) {
        const entry = prev.inboxDetailsById?.[id];
        if (entry?.item) {
          if (nextDetails === prev.inboxDetailsById) nextDetails = { ...prev.inboxDetailsById };
          nextDetails[id] = { ...entry, item: applyItemPatch(entry.item) };
        }
      }
      return {
        ...prev,
        inbox: nextInbox,
        inboxDetailsById: nextDetails,
        unreadCount: nextInbox.filter((i) => i.unread && !i.archived && i.status === "open").length,
      };
    });
    const refreshDetachedDetails = async () => {
      const cur = getState();
      const inList = new Set(cur.inbox.map((i) => i.id));
      const detailIds = list.filter((id) => !inList.has(id) || Boolean(cur.inboxDetailsById?.[id]));
      if (detailIds.length > 0) {
        await Promise.all(detailIds.map((id) => loadInboxDetail(id)));
      }
    };
    try {
      await api.inboxUpdate({ ids: list, ...patch });
      await refreshInbox();
      await refreshDetachedDetails();
    } catch {
      await refreshInbox();
      await refreshDetachedDetails();
    }
  }

  async function replyInbox(itemId, rawText, rawFiles) {
    const text = String(rawText ?? "").trim();
    const files = (Array.isArray(rawFiles) ? rawFiles : [])
      .map(normalizeAttachment)
      .filter(Boolean);
    const fileNames = files.map((f) => f.name);
    if (!text && files.length === 0) return null;
    const effectiveText = text || `Attached ${fileNames.join(", ")}`;
    update({ sendingError: "" });
    const existingItem = state.inbox.find((i) => i.id === itemId);
    const existingSid = existingItem?.sessionId || "";
    const optimisticKey = existingSid || "__inbox_pending__";
    const optimisticId = nextOptimisticId();
    const isSlashStop = /^\/stop(?:\s|$)/i.test(effectiveText);
    const isSlashContextCmd =
      isSlashStop || /^\/(?:fresh|compact|clear|new)(?:\s|$)/i.test(effectiveText);
    const optimisticTurn = {
      id: optimisticId,
      userText: effectiveText,
      ...(fileNames.length > 0 ? { files: fileNames } : {}),
      done: false,
    };

    if (!isSlashContextCmd) {
      update((prev) => {
        const cur = prev.sessionDetails[optimisticKey] ?? {
          id: existingSid,
          title: existingItem ? `Inbox: ${existingItem.campaignName}` : "Inbox thread",
          updatedAt: new Date().toISOString(),
          current: true,
          turns: [],
        };
        return {
          ...prev,
          ...(existingSid ? {} : { inboxPendingItemId: itemId }),
          streamingSessionId: optimisticKey,
          sessionDetails: {
            ...prev.sessionDetails,
            [optimisticKey]: {
              ...cur,
              turns: [...(cur.turns ?? []), optimisticTurn],
            },
          },
        };
      });
    } else if (!isSlashStop) {
      update({ streamingSessionId: optimisticKey });
    }
    if (existingSid) {
      connectStream(existingSid);
    }

    try {
      const res = await api.inboxReply(itemId, effectiveText, files);
      const sid = res?.sessionId || existingSid;
      const wasHandled = Boolean(res?.handled);
      const sentMsgId = typeof res?.messageId === "string" ? res.messageId : "";

      if (sid) {
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (nextDetails.__inbox_pending__) {
            delete nextDetails.__inbox_pending__;
          }
          const nextInbox = prev.inbox.map((item) =>
            item.id === itemId ? { ...item, sessionId: sid, unread: false } : item,
          );
          reconcileOptimisticTurn(nextDetails, {
            optimisticKey,
            optimisticId,
            optimisticTurn,
            sid,
            sentMsgId,
            wasHandled,
            isSlashContextCmd,
            fallbackTitle: existingItem ? `Inbox: ${existingItem.campaignName}` : "Inbox thread",
          });
          return {
            ...prev,
            inbox: nextInbox,
            unreadCount: nextInbox.filter((i) => i.unread && !i.archived && i.status === "open")
              .length,
            inboxPendingItemId: prev.inboxPendingItemId === itemId ? "" : prev.inboxPendingItemId,
            streamingSessionId: wasHandled
              ? prev.streamingSessionId === sid || prev.streamingSessionId === "__inbox_pending__"
                ? ""
                : prev.streamingSessionId
              : sid,
            sessionDetails: nextDetails,
          };
        });
        connectStream(sid);
        const [loaded] = await Promise.all([
          loadSession(sid),
          refreshInbox(),
          refreshSessions(),
          refreshPermissions(),
        ]);
        const loadedTurns = Array.isArray(loaded?.turns) ? loaded.turns : [];
        const liveTurns = Array.isArray(getState().sessionDetails[sid]?.turns)
          ? getState().sessionDetails[sid].turns
          : [];
        const effectiveTurns = liveTurns.length > 0 ? liveTurns : loadedTurns;
        const matchedTurn = sentMsgId
          ? effectiveTurns.find((t) => t && t.id === sentMsgId)
          : undefined;
        const anyPending = effectiveTurns.some((t) => t && !t.done);
        const stillStreaming =
          !wasHandled &&
          !isSlashStop &&
          (anyPending ||
            (!isSlashContextCmd && Boolean(sentMsgId) && !matchedTurn) ||
            Boolean(matchedTurn && !matchedTurn.done));
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (stillStreaming && !isSlashContextCmd && sentMsgId && !matchedTurn) {
            const cur = nextDetails[sid] ?? {
              id: sid,
              title: existingItem ? `Inbox: ${existingItem.campaignName}` : "Inbox thread",
              updatedAt: new Date().toISOString(),
              current: true,
              turns: [],
            };
            const curTurns = Array.isArray(cur.turns) ? cur.turns : [];
            if (!curTurns.some((t) => t && t.id === sentMsgId)) {
              nextDetails[sid] = {
                ...cur,
                turns: [...curTurns, { ...optimisticTurn, id: sentMsgId }],
              };
            }
          }
          return {
            ...prev,
            streamingSessionId: stillStreaming
              ? sid
              : prev.streamingSessionId === sid || prev.streamingSessionId === "__inbox_pending__"
                ? ""
                : prev.streamingSessionId,
            sessionDetails: nextDetails,
          };
        });
      } else {
        await refreshInbox();
        update((prev) => {
          const nextDetails = { ...prev.sessionDetails };
          if (nextDetails.__inbox_pending__) delete nextDetails.__inbox_pending__;
          return {
            ...prev,
            inboxPendingItemId: prev.inboxPendingItemId === itemId ? "" : prev.inboxPendingItemId,
            streamingSessionId:
              prev.streamingSessionId === "__inbox_pending__" ? "" : prev.streamingSessionId,
            sessionDetails: nextDetails,
          };
        });
      }
      return res;
    } catch (e) {
      update((prev) => {
        const nextDetails = { ...prev.sessionDetails };
        if (nextDetails.__inbox_pending__) delete nextDetails.__inbox_pending__;
        if (existingSid && nextDetails[existingSid]) {
          nextDetails[existingSid] = {
            ...nextDetails[existingSid],
            turns: (nextDetails[existingSid].turns ?? []).filter((t) => t && t.id !== optimisticId),
          };
        }
        return {
          ...prev,
          inboxPendingItemId: prev.inboxPendingItemId === itemId ? "" : prev.inboxPendingItemId,
          streamingSessionId:
            prev.streamingSessionId === optimisticKey ? "" : prev.streamingSessionId,
          sendingError: errMsg(e),
          sessionDetails: nextDetails,
        };
      });
      return null;
    }
  }

  async function resolveInboxNeed(item, resolution, note) {
    try {
      await api.resolveNeed({
        needId: item.needId,
        ...(item.runId ? { runId: item.runId } : {}),
        resolution: normalizeNeedResolution(resolution),
        ...(note ? { note } : {}),
      });
      if (
        typeof window !== "undefined" &&
        typeof window.dispatchEvent === "function" &&
        typeof CustomEvent === "function"
      ) {
        window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
      }
      await Promise.all([refreshInbox(), refreshBriefing()]);
      const cur = getState();
      if (
        item.id &&
        (cur.inboxDetailsById?.[item.id] || !cur.inbox.some((i) => i.id === item.id))
      ) {
        await loadInboxDetail(item.id);
      }
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function addMemory(text) {
    const clean = String(text ?? "").trim();
    if (!clean) return false;
    try {
      await api.memoriesAdd(clean);
      await refreshMemories();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function deleteMemory(memoryId) {
    try {
      await api.memoriesDelete(memoryId);
      await refreshMemories();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function uploadFile(file, opts) {
    const normalized = normalizeUploadFile(file, opts);
    const prepared = await maybeConvertUnsupportedImageToPng(file, normalized.contentType);
    const uploadName = prepared.convertedToPng
      ? normalized.name.replace(/\.[^.]+$/, ".png")
      : normalized.name;
    const contentBase64 = await fileToBase64(prepared.blob);
    const res = await api.libraryUpload({
      name: uploadName,
      contentType: prepared.contentType || "application/octet-stream",
      contentBase64,
    });
    await refreshLibrary();
    const item = res?.item;
    return {
      ...(item?.id ? { id: item.id } : {}),
      name: item?.name || uploadName,
      ...(item?.type || prepared.contentType ? { type: item?.type || prepared.contentType } : {}),
    };
  }

  async function deleteLibraryItem(itemId) {
    try {
      await api.libraryDelete(itemId);
      await refreshLibrary();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  async function toggleBotPlugin(pluginId, enabled) {
    try {
      await api.botPluginsSetEnabled(pluginId, enabled);
      await refreshBotPlugins();
      return true;
    } catch (e) {
      update({ sendingError: errMsg(e) });
      return false;
    }
  }

  function setGuidedDraftHandler(fn) {
    guidedDraftHandler = typeof fn === "function" ? fn : null;
    return () => {
      if (guidedDraftHandler === fn) guidedDraftHandler = null;
    };
  }

  function setCornerCloser(fn) {
    cornerCloser = typeof fn === "function" ? fn : null;
    return () => {
      if (cornerCloser === fn) cornerCloser = null;
    };
  }

  function resetGuidedSession() {
    update((prev) => {
      const nextDetails = { ...prev.sessionDetails };
      if (nextDetails.__guided_pending__) delete nextDetails.__guided_pending__;
      return {
        ...prev,
        guidedSessionId: "",
        guidedScopeId: "",
        streamingSessionId:
          prev.streamingSessionId === prev.guidedSessionId ||
          prev.streamingSessionId === "__guided_pending__"
            ? ""
            : prev.streamingSessionId,
        sendingError: "",
        sessionDetails: nextDetails,
      };
    });
  }

  async function hydrateGuidedSession(sessionId, scopeId) {
    const cleanSid = typeof sessionId === "string" ? sessionId.trim() : "";
    const cleanScope = typeof scopeId === "string" ? scopeId.trim() : "";
    if (!cleanSid && !cleanScope) {
      resetGuidedSession();
      return "";
    }
    let resolvedSid = cleanSid;
    update((prev) => {
      const nextDetails = { ...prev.sessionDetails };
      if (nextDetails.__guided_pending__) delete nextDetails.__guided_pending__;
      return {
        ...prev,
        guidedSessionId: cleanSid,
        guidedScopeId: cleanScope,
        sendingError: "",
        sessionDetails: nextDetails,
      };
    });
    if (!resolvedSid && cleanScope) {
      try {
        const res = await api.sessionsList({ scopeKind: "page", scopeId: cleanScope, limit: 5 });
        const list = Array.isArray(res?.sessions) ? res.sessions : [];
        const match =
          list.find((s) => s && s.scopeId === cleanScope && s.current) ??
          list.find((s) => s && s.scopeId === cleanScope) ??
          list[0];
        if (match?.id) {
          resolvedSid = match.id;
          update({ guidedSessionId: resolvedSid, guidedScopeId: cleanScope });
        }
      } catch {
        // Keep scope bound even if session listing fails transiently.
      }
    }
    if (resolvedSid) {
      connectStream(resolvedSid);
      await loadSession(resolvedSid);
    }
    return resolvedSid;
  }

  async function openPage(pageId, version) {
    const cleanId = String(pageId ?? "").trim();
    if (!cleanId) return null;
    const seq = ++pageLoadSeq;
    const targetVer = typeof version === "number" && version >= 1 ? version : null;
    update((prev) => ({
      ...prev,
      openPageId: cleanId,
      openPageVersion: targetVer,
      pageDetail: prev.pageDetail?.id === cleanId ? prev.pageDetail : null,
      pageLoading: true,
      pageError: "",
      pageDataWaiting: false,
    }));
    try {
      const res = await api.pageGet(cleanId, targetVer ? { version: targetVer } : undefined);
      if (seq !== pageLoadSeq) return null;
      const page = res?.page ?? res ?? null;
      update({
        pageDetail: page,
        openPageVersion: page?.n ?? targetVer,
        pageLoading: false,
        pageError: "",
      });
      if (page?.type === "text/html" && page?.source === "pages" && page?.n) {
        try {
          const snap = await api.pageData(page.id, page.n);
          if (seq === pageLoadSeq) {
            update({ pageDataWaiting: Boolean(snap?.waiting) });
          }
        } catch {
          // Ignore transient data status probe errors.
        }
      }
      return page;
    } catch (e) {
      if (seq !== pageLoadSeq) return null;
      update({ pageLoading: false, pageError: errMsg(e) });
      return null;
    }
  }

  function closePage() {
    pageLoadSeq += 1;
    update({
      openPageId: "",
      openPageVersion: null,
      pageDetail: null,
      pageLoading: false,
      pageError: "",
      pageDataWaiting: false,
      pageBusy: false,
    });
  }

  async function tickPageTask(pageId, input) {
    update({ pageBusy: true, pageError: "" });
    try {
      await api.pageTick(pageId, input);
      await openPage(pageId);
      return true;
    } catch (e) {
      update({ pageError: errMsg(e) });
      return false;
    } finally {
      update({ pageBusy: false });
    }
  }

  async function restorePageVersion(pageId, version) {
    update({ pageBusy: true, pageError: "" });
    try {
      await api.pageRestore(pageId, version);
      await openPage(pageId);
      return true;
    } catch (e) {
      update({ pageError: errMsg(e) });
      return false;
    } finally {
      update({ pageBusy: false });
    }
  }

  async function allowPageData(pageId, version) {
    update({ pageBusy: true, pageError: "" });
    try {
      await api.pageAllow(pageId, version);
      const snap = await api.pageData(pageId, version);
      update({ pageDataWaiting: Boolean(snap?.waiting) });
      return snap;
    } catch (e) {
      update({ pageError: errMsg(e) });
      return null;
    } finally {
      update({ pageBusy: false });
    }
  }

  async function sayFromPage(pageId, text) {
    update({ pageBusy: true, pageError: "" });
    try {
      await api.pageSay(pageId, text);
      void refreshSessions();
      return true;
    } catch (e) {
      update({ pageError: errMsg(e) });
      return false;
    } finally {
      update({ pageBusy: false });
    }
  }

  function dispose() {
    disposed = true;
    pageLoadSeq += 1;
    guidedDraftHandler = null;
    cornerCloser = null;
    if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(deltaRafId);
      deltaRafId = null;
    }
    pendingDeltas.clear();
    if (hiddenPauseTimer) {
      clearTimeout(hiddenPauseTimer);
      hiddenPauseTimer = null;
    }
    if (visibilityListener && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", visibilityListener);
      visibilityListener = null;
    }
    cancelUiContextPush();
    closeStream();
    listeners.clear();
  }

  return {
    api,
    clientId,
    getState,
    subscribe,
    update,
    bootLight,
    ensureActive,
    ensureSurface,
    bootstrap,
    refreshStatus,
    refreshBriefing,
    triggerBriefingRefresh,
    refreshSessions,
    loadSession,
    refreshPermissions,
    loadProviderModels,
    refreshConfig,
    refreshInbox,
    loadInboxDetail,
    triggerInboxBriefingRefresh,
    stopInboxBriefing,
    refreshMemories,
    refreshLibrary,
    refreshBotPlugins,
    connectStream,
    selectSession,
    syncOverlayScope,
    applyPendingOverlayScope,
    pushUiContextNow,
    scheduleUiContextPush,
    cancelUiContextPush,
    setGuidedDraftHandler,
    setCornerCloser,
    resetGuidedSession,
    hydrateGuidedSession,
    startFreshThread,
    sendMessage,
    stopTurn,
    resolveAsk,
    setPermissionMode,
    deletePermissionRule,
    updateConfig,
    updateInboxItems,
    replyInbox,
    resolveInboxNeed,
    addMemory,
    deleteMemory,
    uploadFile,
    deleteLibraryItem,
    toggleBotPlugin,
    openPage,
    closePage,
    tickPageTask,
    restorePageVersion,
    allowPageData,
    sayFromPage,
    dispose,
  };
}

// =============================================================================
// Shared UI Helpers & Chat Module Hook
// =============================================================================

let cachedChatMod = null;
let cachedChatPromise = null;

function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.hasOwn(b, k) || !Object.is(a[k], b[k])) return false;
  }
  return true;
}

function makeSharedUi(rt, store) {
  const {
    createElement: h,
    Fragment,
    useState,
    useEffect,
    useLayoutEffect,
    useRef,
    useSyncExternalStore,
  } = rt.React;
  const memo = typeof rt.React?.memo === "function" ? rt.React.memo : (c) => c;
  const useCallback =
    typeof rt.React?.useCallback === "function" ? rt.React.useCallback : (fn) => fn;
  const useMemo = typeof rt.React?.useMemo === "function" ? rt.React.useMemo : (fn) => fn();
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const BrandThermy = rt.brand?.Thermy ?? M?.Thermy ?? null;

  function useThermyState() {
    return useSyncExternalStore(store.subscribe, store.getState, store.getState);
  }

  function useThermySelector(selector) {
    const selRef = useRef(selector);
    selRef.current = selector;
    const snapRef = useRef({ has: false, value: undefined });
    const getSnapshot = () => {
      const next = selRef.current(store.getState());
      if (snapRef.current.has && shallowEqual(snapRef.current.value, next)) {
        return snapRef.current.value;
      }
      snapRef.current = { has: true, value: next };
      return next;
    };
    return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  }

  function useViewportWidth() {
    const [width, setWidth] = useState(() =>
      typeof window !== "undefined" ? window.innerWidth : 1440,
    );
    useEffect(() => {
      if (typeof window === "undefined") return undefined;
      const onResize = () => setWidth(window.innerWidth);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }, []);
    return width;
  }

  function useChatModule() {
    const [mod, setMod] = useState(() => cachedChatMod);
    useEffect(() => {
      if (cachedChatMod) {
        setMod(cachedChatMod);
        return undefined;
      }
      if (typeof rt?.magnesium?.loadChat !== "function") return undefined;
      let alive = true;
      if (!cachedChatPromise) {
        cachedChatPromise = rt.magnesium.loadChat().then((m) => {
          cachedChatMod = m;
          return m;
        });
      }
      cachedChatPromise
        .then((m) => {
          if (alive) setMod(m);
        })
        .catch((err) => {
          cachedChatPromise = null;
          console.error("[thermy] Failed to load chat module:", err);
        });
      return () => {
        alive = false;
      };
    }, []);
    return mod;
  }

  function ThermyAvatar(props) {
    if (BrandThermy) return h(BrandThermy, props);
    const px = props?.px ?? (props?.size === "medium" ? 44 : 28);
    return h(
      "span",
      {
        className: "inline-flex items-center justify-center text-brand-accent",
        style: { width: px, height: px },
        "aria-hidden": "true",
      },
      ICONS.flame(h, "size-4"),
    );
  }

  function ThermyNavGlyph() {
    return h(
      "span",
      {
        className: "inline-flex items-center justify-center",
        style: { width: 18, height: 18 },
      },
      h(ThermyAvatar, { px: 18, still: true }),
    );
  }

  function InboxUnreadBadge() {
    const unreadCount = useThermySelector((s) => s.unreadCount);
    if (!unreadCount || unreadCount <= 0) return null;
    return h(M.Count, null, unreadCount);
  }

  const CollapsedTrace = memo(function CollapsedTrace({
    steps,
    chatMod,
    working = false,
    label = "Thermy is working…",
  }) {
    const [open, setOpen] = useState(false);
    const normalizedSteps = (steps ?? [])
      .map((s, idx) => normalizeTraceStep(s, idx))
      .filter(Boolean);
    if (normalizedSteps.length === 0) return null;
    const tools = normalizedSteps.filter((s) => s.type === "tool");
    const failed = tools.filter((t) => Boolean(t.error)).length;
    const thought = normalizedSteps.some((s) => s.type === "reasoning");
    const title = working
      ? label
      : !tools.length
        ? "Thought"
        : `${thought ? "Thought and used" : "Used"} ${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;
    const description =
      !working && failed
        ? `${failed} failed`
        : `${normalizedSteps.length} ${normalizedSteps.length === 1 ? "step" : "steps"}`;

    if (chatMod?.Trace && chatMod?.TraceCollapsible && chatMod?.TraceSteps) {
      return h(
        chatMod.Trace,
        null,
        h(
          chatMod.TraceCollapsible,
          { open, onOpenChange: setOpen },
          h(
            chatMod.TraceCollapsibleTrigger,
            null,
            h(
              chatMod.TraceLine,
              { status: working ? "running" : failed ? "error" : undefined },
              h(
                chatMod.TraceIcon,
                null,
                working
                  ? ICONS.loaderCircle(h, "size-3.5 animate-spin")
                  : failed
                    ? ICONS.circleAlert(h, "size-3.5")
                    : ICONS.circleCheck(h, "size-3.5"),
              ),
              h(chatMod.TraceTitle, null, title),
              h(chatMod.TraceDescription, null, description),
            ),
          ),
          h(
            chatMod.TraceCollapsibleContent,
            null,
            h(chatMod.TraceSteps, {
              steps: normalizedSteps,
              working,
              toolLabels: THERMY_TOOL_LABELS,
            }),
          ),
        ),
      );
    }

    const firstTool = tools[0];
    const firstLabel = firstTool ? lookupThermyToolLabel(firstTool.name) : undefined;
    const detailText =
      firstTool && firstLabel
        ? `${firstTool.error ? firstLabel.failed : firstTool.done ? firstLabel.done : firstLabel.doing}`
        : description;
    return h(
      "div",
      { className: "rounded-md border border-border bg-muted/60 px-2.5 py-1.5 text-xs text-soft" },
      `${title} · ${detailText}`,
    );
  });

  function CopyReplyButton({ text }) {
    const [copied, setCopied] = useState(false);
    return h(
      P.Button,
      {
        type: "button",
        variant: "ghost",
        size: "icon-xs",
        "aria-label": "Copy reply",
        title: copied ? "Copied" : "Copy",
        onClick: () => {
          void navigator.clipboard?.writeText(text).catch(() => {});
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        },
        className: "text-quiet hover:text-foreground",
      },
      copied ? ICONS.check(h, "size-3.5") : ICONS.copy(h, "size-3.5"),
    );
  }

  const MarkdownText = memo(function MarkdownText({
    text,
    chatMod,
    navigate,
    markdownComponents,
    streaming = false,
  }) {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const normalized = useMemo(() => normalizeThermyMarkdownLinks(text, origin), [text, origin]);
    const onInternalLink = useCallback(
      (href, event) => {
        const parsed = parseThermyInternalLink(href, origin);
        if (!parsed) return;
        event.preventDefault();
        if (parsed.kind === "page") {
          void store.openPage(parsed.id, parsed.version);
          return;
        }
        if (parsed.kind === "route") {
          if (navigate) {
            navigate(parsed.hash);
          } else if (typeof window !== "undefined") {
            window.location.hash = parsed.hash;
          }
        }
      },
      [navigate, origin],
    );
    if (chatMod?.Markdown) {
      return h(
        chatMod.Markdown,
        {
          mode: streaming ? "streaming" : "static",
          onInternalLink,
          ...(markdownComponents ? { components: markdownComponents } : {}),
        },
        normalized,
      );
    }
    const paragraphs = normalized
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paragraphs.length > 1) {
      return h(
        "div",
        { className: "flex flex-col gap-3 text-sm leading-relaxed text-foreground" },
        ...paragraphs.map((p, idx) =>
          h("p", { key: idx, className: "m-0 whitespace-pre-wrap" }, p),
        ),
      );
    }
    return h(
      "div",
      { className: "whitespace-pre-wrap text-sm leading-relaxed text-foreground" },
      normalized,
    );
  });

  function SavedPageCard({ page }) {
    return h(
      "button",
      {
        type: "button",
        "data-testid": "thermy-page-card",
        "data-page-id": page.id,
        onClick: () => void store.openPage(page.id),
        className:
          "flex w-full cursor-pointer items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-chosen/60 focus-visible:ring-2 focus-visible:ring-ring",
      },
      h(
        "span",
        { className: "flex min-w-0 items-center gap-2.5" },
        h(
          "span",
          {
            className:
              "inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-surface-header text-soft",
          },
          ICONS.fileText(h, "size-3.5"),
        ),
        h(
          "span",
          { className: "flex min-w-0 flex-col gap-0.5" },
          h("span", { className: "truncate text-xs font-medium text-foreground" }, page.title),
          h(
            "span",
            { className: "font-mono text-[11px] text-quiet" },
            `${page.isHtml ? "Interactive page" : "Page"} · v${page.version}`,
          ),
        ),
      ),
      h(
        "span",
        { className: "inline-flex shrink-0 items-center gap-1 text-xs font-medium text-soft" },
        "Open",
        ICONS.chevronRight(h, "size-3.5"),
      ),
    );
  }

  const TurnItem = memo(function TurnItem({ turn, chatMod, navigate }) {
    const savedPages = useMemo(() => extractSavedPagesFromSteps(turn.steps), [turn.steps]);
    const blocks = useMemo(
      () => buildThermyReplyBlocks(turn),
      [turn.parts, turn.steps, turn.reply],
    );
    const isStreamingTurn = !turn.done;
    const scrollerItem = P?.MessageScrollerItem;
    const renderedBlocks = blocks.map((block, i) =>
      block.kind === "text"
        ? h(
            "div",
            { key: `text-${i}`, className: "min-w-0 text-sm leading-relaxed text-foreground" },
            h(MarkdownText, {
              text: block.text,
              chatMod,
              navigate,
              streaming: isStreamingTurn && i === blocks.length - 1,
            }),
          )
        : h(CollapsedTrace, {
            key: `steps-${i}`,
            steps: block.steps,
            working: isStreamingTurn && i === blocks.length - 1,
            label: "Thermy is working…",
            chatMod,
          }),
    );
    const inner = h(
      Fragment,
      null,
      (turn.userText || (turn.files && turn.files.length > 0)) &&
        (chatMod?.Message && chatMod?.Bubble
          ? h(
              chatMod.Message,
              { align: "end" },
              h(
                chatMod.MessageContent,
                null,
                turn.files &&
                  turn.files.length > 0 &&
                  h(
                    "div",
                    { className: "flex flex-wrap justify-end gap-1.5" },
                    ...turn.files.map((f, idx) => {
                      const fileName = attachmentDisplayName(f);
                      const fileKey = (typeof f === "object" && f?.id) || `${fileName}-${idx}`;
                      return h(
                        "span",
                        {
                          key: fileKey,
                          className:
                            "inline-flex items-center gap-1 rounded-sm border border-border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-soft",
                        },
                        isImageAttachment(f)
                          ? ICONS.image(h, "size-3")
                          : ICONS.fileText(h, "size-3"),
                        fileName,
                      );
                    }),
                  ),
                turn.userText &&
                  h(
                    chatMod.Bubble,
                    { align: "end", variant: "muted" },
                    h(chatMod.BubbleContent, { className: "rounded-md text-sm" }, turn.userText),
                  ),
              ),
            )
          : h(
              "div",
              { className: "flex flex-col items-end gap-1" },
              turn.files &&
                turn.files.length > 0 &&
                h(
                  "div",
                  { className: "flex flex-wrap justify-end gap-1.5" },
                  ...turn.files.map((f, idx) => {
                    const fileName = attachmentDisplayName(f);
                    const fileKey = (typeof f === "object" && f?.id) || `${fileName}-${idx}`;
                    return h(
                      "span",
                      {
                        key: fileKey,
                        className:
                          "inline-flex items-center gap-1 rounded-sm border border-border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-soft",
                      },
                      isImageAttachment(f) ? ICONS.image(h, "size-3") : ICONS.fileText(h, "size-3"),
                      fileName,
                    );
                  }),
                ),
              turn.userText &&
                h(
                  "div",
                  {
                    className: "rounded-md bg-muted px-3 py-2 text-sm text-foreground",
                    style: { maxWidth: "85%" },
                  },
                  turn.userText,
                ),
            )),
      (blocks.length > 0 || turn.error || !turn.done) &&
        (chatMod?.Message
          ? h(
              chatMod.Message,
              { align: "start" },
              h(
                chatMod.MessageContent,
                { className: "gap-2.5" },
                ...renderedBlocks,
                savedPages.length > 0 &&
                  h(
                    "div",
                    { className: "flex flex-col gap-1.5" },
                    ...savedPages.map((pg) => h(SavedPageCard, { key: pg.id, page: pg })),
                  ),
                blocks.length === 0 &&
                  !turn.done &&
                  !turn.error &&
                  h(
                    "span",
                    { className: "animate-pulse text-xs text-quiet" },
                    "Thermy is working…",
                  ),
                turn.error && h(M.Wrong, { said: turn.error }),
                turn.done &&
                  turn.reply &&
                  chatMod?.MessageFooter &&
                  h(
                    chatMod.MessageFooter,
                    { className: "px-0 pt-0.5" },
                    h(CopyReplyButton, { text: turn.reply }),
                  ),
              ),
            )
          : h(
              "div",
              { className: "flex flex-col gap-2" },
              ...renderedBlocks,
              savedPages.length > 0 &&
                h(
                  "div",
                  { className: "flex flex-col gap-1.5" },
                  ...savedPages.map((pg) => h(SavedPageCard, { key: pg.id, page: pg })),
                ),
              blocks.length === 0 &&
                !turn.done &&
                !turn.error &&
                h("span", { className: "animate-pulse text-xs text-quiet" }, "Thermy is working…"),
              turn.error && h(M.Wrong, { said: turn.error }),
            )),
    );
    return scrollerItem ? h(scrollerItem, { className: "flex flex-col gap-3" }, inner) : inner;
  });

  const TurnsStream = memo(function TurnsStream({ turns, chatMod, navigate }) {
    return h(
      Fragment,
      null,
      ...(turns ?? []).map((turn) => h(TurnItem, { key: turn.id, turn, chatMod, navigate })),
    );
  });

  let nextPageViewerHostId = 0;
  const pageViewerHostIds = [];
  const pageViewerHostListeners = new Set();
  function registerPageViewerHost(id) {
    pageViewerHostIds.push(id);
    for (const fn of pageViewerHostListeners) fn();
    return () => {
      const idx = pageViewerHostIds.indexOf(id);
      if (idx >= 0) pageViewerHostIds.splice(idx, 1);
      for (const fn of pageViewerHostListeners) fn();
    };
  }

  function ThermyPageViewerDialog({ navigate }) {
    const state = useThermySelector((s) => ({
      openPageId: s.openPageId,
      pageDetail: s.pageDetail,
      pageLoading: s.pageLoading,
      pageError: s.pageError,
      pageDataWaiting: s.pageDataWaiting,
      pageBusy: s.pageBusy,
    }));
    const chatMod = useChatModule();
    const [copied, setCopied] = useState(false);
    const [frameError, setFrameError] = useState("");
    const [pendingSay, setPendingSay] = useState(null);
    const shellRef = useRef(null);
    const portRef = useRef(null);

    const open = Boolean(state.openPageId);
    const page = state.pageDetail;
    const isHtml = Boolean(page && page.type === "text/html" && page.source === "pages");
    const isMarkdown = Boolean(page && page.type === "text/markdown");
    const versions = Array.isArray(page?.versions) ? page.versions : [];
    const latestVersion = versions[0]?.n ?? page?.n ?? 1;
    const isLatest = !page || page.n === latestVersion;
    const origin = typeof window !== "undefined" ? window.location.origin : "";

    useEffect(() => {
      setFrameError("");
      setPendingSay(null);
      setCopied(false);
    }, [page?.id, page?.n]);

    // Host MessageChannel bridge for sandboxed interactive HTML pages (fxpage protocol)
    useEffect(() => {
      if (!open || !isHtml || !page || typeof window === "undefined") {
        portRef.current = null;
        return undefined;
      }
      const currentPageId = page.id;
      const currentVersion = page.n;

      const onMessage = (event) => {
        if (event.data?.fxpage !== 1) return;
        const port = event.ports?.[0];
        if (!port) return;
        const shellWin = shellRef.current?.contentWindow;
        if (!shellWin) return;
        let expectedFrame = null;
        try {
          expectedFrame = shellWin.frames?.[0] ?? null;
        } catch {
          expectedFrame = null;
        }
        if (expectedFrame && event.source !== expectedFrame) return;

        portRef.current = port;
        port.onmessage = async (msg) => {
          const payload = msg.data;
          if (!payload || typeof payload !== "object") return;
          const { id, op, args = [] } = payload;
          const reply = (res) => {
            try {
              port.postMessage({ id, ...res });
            } catch {
              // Ignore closed port.
            }
          };
          try {
            if (op === "get" || op === "del" || op === "list") {
              const out = await store.api.pageSaved(currentPageId, {
                op,
                key: String(args[0] ?? ""),
              });
              reply({ ok: true, value: out?.value ?? null });
              return;
            }
            if (op === "set") {
              await store.api.pageSaved(currentPageId, {
                op: "set",
                key: String(args[0] ?? ""),
                value: String(args[1] ?? ""),
              });
              reply({ ok: true, value: null });
              return;
            }
            if (op === "data") {
              const snap = await store.api.pageData(currentPageId, currentVersion);
              store.update({ pageDataWaiting: Boolean(snap?.waiting) });
              reply({ ok: true, value: snap?.data ?? null });
              return;
            }
            if (op === "say") {
              const text = String(args[0] ?? "").trim();
              if (!text || text.length > 4000 || text.startsWith("/")) {
                reply({ ok: false, error: "A page cannot send that message." });
                return;
              }
              setPendingSay({ text, resolve: reply });
              return;
            }
            if (op === "open") {
              const rawUrl = String(args[0] ?? "").trim();
              const parsed = parseThermyInternalLink(rawUrl, origin);
              if (parsed?.kind === "page") {
                void store.openPage(parsed.id, parsed.version);
                reply({ ok: true, value: null });
                return;
              }
              if (parsed?.kind === "route") {
                store.closePage();
                if (navigate) navigate(parsed.hash);
                else window.location.hash = parsed.hash;
                reply({ ok: true, value: null });
                return;
              }
              if (/^https?:\/\//i.test(rawUrl)) {
                window.open(rawUrl, "_blank", "noopener,noreferrer");
                reply({ ok: true, value: null });
                return;
              }
              reply({ ok: false, error: "Blocked unsafe link protocol." });
              return;
            }
            if (op === "error") {
              const words = String(args[0] ?? "").trim();
              if (words) setFrameError(words.slice(0, 500));
              reply({ ok: true, value: null });
              return;
            }
            reply({ ok: false, error: `Unsupported fxpage op "${String(op)}".` });
          } catch (err) {
            reply({ ok: false, error: errMsg(err) });
          }
        };
      };

      window.addEventListener("message", onMessage);
      return () => {
        window.removeEventListener("message", onMessage);
        if (portRef.current) {
          try {
            portRef.current.close();
          } catch {
            // Ignore close errors.
          }
          portRef.current = null;
        }
      };
    }, [open, isHtml, page?.id, page?.n, origin, navigate]);

    const taskLines =
      isMarkdown && page?.source === "pages" && isLatest ? findMarkdownTaskLines(page.text) : [];
    const markdownComponents =
      isMarkdown && page?.source === "pages" && isLatest
        ? {
            input: ({ type, checked, node }) => {
              if (type !== "checkbox") return null;
              const startLine = node?.position?.start?.line;
              const directLine =
                typeof startLine === "number" && startLine >= 1 ? startLine - 1 : -1;
              const isChecked = Boolean(checked);
              const canTick = (directLine >= 0 || taskLines.length > 0) && !state.pageBusy;
              return h(
                "button",
                {
                  type: "button",
                  role: "checkbox",
                  "data-thermy-task-checkbox": "true",
                  "aria-checked": isChecked,
                  "aria-label": isChecked ? "Mark task incomplete" : "Mark task complete",
                  disabled: !canTick,
                  onClick: (event) => {
                    if (!canTick) return;
                    let lineIdx = directLine;
                    if (lineIdx < 0) {
                      const root = event.currentTarget?.closest?.(
                        '[data-testid="thermy-page-markdown-body"]',
                      );
                      if (root) {
                        const boxes = Array.from(
                          root.querySelectorAll('[data-thermy-task-checkbox="true"]'),
                        );
                        const boxIdx = boxes.indexOf(event.currentTarget);
                        if (boxIdx >= 0 && boxIdx < taskLines.length) {
                          lineIdx = taskLines[boxIdx];
                        }
                      }
                    }
                    if (lineIdx < 0) return;
                    void store.tickPageTask(page.id, {
                      n: page.n,
                      line: lineIdx,
                      done: !isChecked,
                    });
                  },
                  className: `mr-1.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm border align-text-bottom transition-colors ${
                    isChecked
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-edge bg-background text-transparent hover:border-foreground/60"
                  }`,
                },
                isChecked ? ICONS.check(h, "size-3") : null,
              );
            },
          }
        : undefined;

    const descriptionText = page
      ? page.source === "library"
        ? `Library file · ${page.name || page.id}`
        : `${isHtml ? "Interactive HTML" : "Markdown"} · v${page.n}${page.at ? ` · Updated ${formatRelativeTime(page.at)}` : ""}`
      : state.pageLoading
        ? "Loading page…"
        : undefined;

    const downloadHref = page
      ? `/v1/plugins/thermy/library/${encodeURIComponent(page.id)}`
      : undefined;

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange: (nextOpen) => {
          if (!nextOpen) store.closePage();
        },
        title: page?.title || (state.pageLoading ? "Opening page…" : "Page"),
        description: descriptionText,
        className: "sm:max-w-4xl",
      },
      h(
        "div",
        {
          "data-testid": "thermy-page-viewer",
          className: "flex flex-col gap-3",
        },
        page &&
          h(
            "div",
            {
              className:
                "flex flex-wrap items-center justify-between gap-2 border-y border-border py-2",
            },
            h(
              "div",
              { className: "flex flex-wrap items-center gap-2" },
              versions.length > 1 &&
                h(
                  M.Select,
                  {
                    "aria-label": "Page version",
                    "data-testid": "thermy-page-version-select",
                    value: String(page.n),
                    disabled: state.pageLoading || state.pageBusy,
                    onChange: (e) => {
                      const nextN = Number(e.target.value);
                      if (Number.isInteger(nextN) && nextN >= 1) {
                        void store.openPage(page.id, nextN);
                      }
                    },
                    className: "h-7 text-xs",
                  },
                  ...versions.map((v) =>
                    h(
                      P.NativeSelectOption,
                      { key: v.n, value: String(v.n) },
                      `v${v.n}${v.n === latestVersion ? " (latest)" : ""} · ${formatRelativeTime(v.at)}`,
                    ),
                  ),
                ),
              page.source === "pages" &&
                !isLatest &&
                h(
                  P.Button,
                  {
                    type: "button",
                    size: "xs",
                    variant: "outline",
                    "data-testid": "thermy-page-restore-btn",
                    disabled: state.pageBusy,
                    onClick: () => void store.restorePageVersion(page.id, page.n),
                  },
                  `Restore v${page.n}`,
                ),
            ),
            h(
              "div",
              { className: "flex flex-wrap items-center gap-1.5" },
              !isHtml &&
                page.text &&
                h(
                  P.Button,
                  {
                    type: "button",
                    size: "xs",
                    variant: "ghost",
                    onClick: () => {
                      void navigator.clipboard?.writeText(page.text).catch(() => {});
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1800);
                    },
                    className: "gap-1 text-xs text-soft hover:text-foreground",
                  },
                  copied ? ICONS.check(h, "size-3") : ICONS.copy(h, "size-3"),
                  copied ? "Copied" : "Copy",
                ),
              downloadHref &&
                h(
                  M.Act,
                  {
                    href: downloadHref,
                    download: page.name || `${page.title}.${isHtml ? "html" : "md"}`,
                    className: "h-7 gap-1 px-2 text-xs",
                  },
                  ICONS.download(h, "size-3"),
                  "Download",
                ),
              h(
                P.Button,
                {
                  type: "button",
                  size: "xs",
                  variant: "ghost",
                  disabled: state.pageBusy,
                  onClick: async () => {
                    const id = page.id;
                    store.closePage();
                    await store.deleteLibraryItem(id);
                  },
                  className: "text-xs text-wrong",
                },
                "Delete",
              ),
            ),
          ),
        state.pageError && h(M.Wrong, { said: state.pageError }),
        frameError && h(M.Wrong, { said: `Page script warning: ${frameError}` }),
        isHtml &&
          state.pageDataWaiting &&
          h(
            "div",
            {
              "data-testid": "thermy-page-data-allow-banner",
              className:
                "flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-header px-3 py-2 text-xs",
            },
            h(
              "span",
              { className: "text-foreground" },
              "Thermy sent updated data for this page. Allow this version to read it?",
            ),
            h(
              P.Button,
              {
                type: "button",
                size: "xs",
                disabled: state.pageBusy,
                onClick: async () => {
                  const snap = await store.allowPageData(page.id, page.n);
                  if (snap && portRef.current) {
                    try {
                      portRef.current.postMessage({ event: "data", value: snap.data ?? null });
                    } catch {
                      // Ignore closed port.
                    }
                  }
                },
              },
              "Allow",
            ),
          ),
        pendingSay &&
          h(
            "div",
            {
              "data-testid": "thermy-page-say-banner",
              className:
                "flex flex-col gap-2 rounded-md border border-border bg-surface-header px-3 py-2.5 text-xs",
            },
            h(
              "span",
              { className: "font-medium text-foreground" },
              "This page wants to send a message to Thermy:",
            ),
            h(
              "p",
              {
                className:
                  "m-0 rounded-sm border border-border bg-background px-2.5 py-1.5 whitespace-pre-wrap text-foreground",
              },
              pendingSay.text,
            ),
            h(
              "div",
              { className: "flex items-center gap-2" },
              h(
                P.Button,
                {
                  type: "button",
                  size: "xs",
                  disabled: state.pageBusy,
                  onClick: async () => {
                    const draft = pendingSay;
                    setPendingSay(null);
                    const ok = await store.sayFromPage(page.id, draft.text);
                    draft.resolve(ok ? { ok: true, value: null } : { ok: false, error: "Failed" });
                  },
                },
                "Send to Thermy",
              ),
              h(
                P.Button,
                {
                  type: "button",
                  size: "xs",
                  variant: "ghost",
                  onClick: () => {
                    const draft = pendingSay;
                    setPendingSay(null);
                    draft.resolve({ ok: false, error: "Cancelled by owner." });
                  },
                },
                "Cancel",
              ),
            ),
          ),
        state.pageLoading && !page
          ? h("div", { className: "py-8" }, h(M.Loading, { what: "Loading page" }))
          : page
            ? isHtml
              ? h("iframe", {
                  ref: shellRef,
                  key: `${page.id}:v${page.n}`,
                  "data-testid": "thermy-page-html-frame",
                  title: page.title || "Interactive page",
                  src: `/v1/plugins/thermy/pages/${encodeURIComponent(page.id)}/versions/${encodeURIComponent(String(page.n))}/shell`,
                  className: "w-full rounded-md border border-border bg-background",
                  style: { height: "62dvh", minHeight: 360 },
                })
              : isMarkdown
                ? h(
                    "article",
                    {
                      "data-testid": "thermy-page-markdown-body",
                      className:
                        "min-w-0 overflow-x-auto px-1 py-1 text-sm leading-relaxed text-foreground",
                    },
                    h(MarkdownText, {
                      text: page.text,
                      chatMod,
                      navigate: (target) => {
                        store.closePage();
                        navigate?.(target);
                      },
                      markdownComponents,
                    }),
                  )
                : h(
                    "pre",
                    {
                      "data-testid": "thermy-page-text-body",
                      className:
                        "m-0 overflow-auto rounded-md border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground",
                      style: { maxHeight: "62dvh" },
                    },
                    page.text,
                  )
            : null,
      ),
    );
  }

  function ThermyPageViewerHost({ navigate }) {
    const hostIdRef = useRef(0);
    if (!hostIdRef.current) hostIdRef.current = ++nextPageViewerHostId;
    const myId = hostIdRef.current;
    const [, setTick] = useState(0);

    useEffect(() => {
      const onChange = () => setTick((n) => n + 1);
      pageViewerHostListeners.add(onChange);
      const unregister = registerPageViewerHost(myId);
      return () => {
        pageViewerHostListeners.delete(onChange);
        unregister();
      };
    }, [myId]);

    const isOwner = pageViewerHostIds.length === 0 || pageViewerHostIds[0] === myId;
    if (!isOwner) return null;
    return h(ThermyPageViewerDialog, { navigate });
  }

  // Neutral docked permission ask card (ZERO colored left borders)
  function PermissionCallCard({ ask, compact = false, onResolve }) {
    const [denying, setDenying] = useState(false);
    const [note, setNote] = useState("");
    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState(false);

    const formatted = JSON.stringify(ask.input ?? {}, null, 2);
    const long = formatted.length > 260;
    const isMandatoryHold = Boolean(ask?.mandatoryHold);

    const handleResolve = async (answer, reasonNote) => {
      setBusy(true);
      try {
        await onResolve(answer, reasonNote);
      } finally {
        setBusy(false);
      }
    };

    return h(
      "section",
      {
        "data-testid": `thermy-ask-${ask.id}`,
        "aria-label": `Thermy wants to use ${ask.tool}`,
        className: `grid rounded-md border border-border bg-background text-sm ${
          compact ? "gap-2 p-2.5" : "gap-2.5 p-3"
        }`,
      },
      h(
        "p",
        { className: "font-medium text-foreground" },
        "Thermy wants to use ",
        h("code", { className: "font-mono text-[13px]" }, ask.tool),
      ),
      h(
        "div",
        { className: "grid gap-1" },
        h(
          "pre",
          {
            className:
              "m-0 overflow-auto rounded-sm bg-muted px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground",
            style: { maxHeight: compact ? "6rem" : "10rem" },
          },
          long && !expanded ? `${formatted.slice(0, 260)}…` : formatted,
        ),
        long &&
          h(
            P.Button,
            {
              type: "button",
              size: "xs",
              variant: "ghost",
              onClick: () => setExpanded((v) => !v),
              className: "justify-self-start text-xs text-soft",
            },
            expanded ? "Show less" : "Show all",
          ),
      ),
      ask.reason && h("p", { className: "text-xs text-soft" }, ask.reason),
      isMandatoryHold &&
        h(
          "p",
          { "data-testid": "thermy-ask-mandatory-note", className: "text-xs text-quiet" },
          "Per-call approval required — this action cannot be saved as always allowed.",
        ),
      denying
        ? h(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            h(M.TextInput, {
              "aria-label": "Say why, if you like",
              placeholder: "Say why, if you like",
              value: note,
              onChange: (e) => setNote(e.target.value),
              className: "h-8 min-w-0 flex-1 text-base sm:text-xs",
            }),
            h(
              P.Button,
              {
                type: "button",
                size: "sm",
                variant: "destructive",
                disabled: busy,
                onClick: () => void handleResolve("deny", note),
              },
              "Deny",
            ),
            h(
              P.Button,
              {
                type: "button",
                size: "sm",
                variant: "ghost",
                disabled: busy,
                onClick: () => setDenying(false),
              },
              "Back",
            ),
          )
        : h(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            h(
              P.Button,
              {
                type: "button",
                size: "sm",
                disabled: busy,
                onClick: () => void handleResolve("once"),
              },
              "Allow once",
            ),
            !isMandatoryHold &&
              h(
                P.Button,
                {
                  type: "button",
                  size: "sm",
                  variant: "outline",
                  disabled: busy,
                  onClick: () => void handleResolve("always"),
                },
                `Always allow ${ask.tool}`,
              ),
            h(
              P.Button,
              {
                type: "button",
                size: "sm",
                variant: "ghost",
                disabled: busy,
                onClick: () => setDenying(true),
                className: "text-soft hover:text-foreground",
              },
              "Deny",
            ),
          ),
    );
  }

  function PermissionModeButton({ mode, onPick, disabled = false }) {
    const [open, setOpen] = useState(false);
    const label = PERMISSION_MODES.find((m) => m.value === mode)?.label ?? "Ask";

    return h(
      Fragment,
      null,
      h(
        P.InputGroupButton,
        {
          type: "button",
          size: "icon-sm",
          disabled,
          "aria-label": `Permissions: ${label}`,
          title: `Permissions: ${label}`,
          "data-testid": "thermy-mode-button",
          onClick: () => setOpen(true),
          className: "rounded-md text-soft hover:text-foreground",
        },
        ICONS.shield(h, "size-4"),
      ),
      h(
        M.ResponsiveDialog,
        {
          open,
          onOpenChange: setOpen,
          title: "What Thermy can do alone",
          description: "Read-only lookups run automatically. Choose how Thermy handles changes.",
        },
        h(
          "div",
          {
            className: "grid gap-2 pt-1",
            role: "radiogroup",
            "aria-label": "Permission mode",
            "data-mg-radio-cards": "",
            style: { borderRadius: "var(--radius-md)" },
          },
          ...PERMISSION_MODES.map((opt) => {
            const active = mode === opt.value;
            return h(
              "button",
              {
                key: opt.value,
                type: "button",
                role: "radio",
                "aria-checked": active,
                onClick: () => {
                  void onPick(opt.value);
                  setOpen(false);
                },
                className: `flex w-full cursor-pointer items-start rounded-md border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-muted"
                }`,
                style: {
                  borderRadius: "var(--radius-md)",
                  justifyContent: "flex-start",
                  whiteSpace: "normal",
                },
              },
              h(
                "span",
                { className: "text-sm leading-snug font-normal" },
                h("strong", { className: "font-semibold" }, `${opt.label}. `),
                opt.about,
              ),
            );
          }),
        ),
      ),
    );
  }

  function FxbotComposer({
    state,
    placeholder,
    composerKind = "inline",
    showAttach = true,
    streaming = false,
    onStop,
    onSend,
  }) {
    const [draft, setDraft] = useState("");
    const [attached, setAttached] = useState([]);
    const [uploadingCount, setUploadingCount] = useState(0);
    const [dragActive, setDragActive] = useState(false);
    const [activeIdx, setActiveIdx] = useState(0);
    const [dismissedDraft, setDismissedDraft] = useState(null);
    const navigatedRef = useRef(false);
    const boxRef = useRef(null);
    const fileInputRef = useRef(null);
    const attachedRef = useRef(attached);
    attachedRef.current = attached;
    const uploadingRef = useRef(0);
    const dragDepthRef = useRef(0);
    const previewUrlsRef = useRef(new Set());
    const uploading = uploadingCount > 0;

    const revokePreviewUrl = (url) => {
      if (!url || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
      if (previewUrlsRef.current.has(url)) {
        previewUrlsRef.current.delete(url);
        const revoke = () => {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Ignore already-revoked blob URLs.
          }
        };
        if (typeof setTimeout === "function") setTimeout(revoke, 1000);
        else revoke();
      }
    };

    useEffect(() => {
      return () => {
        if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
        const stale = [...previewUrlsRef.current];
        previewUrlsRef.current.clear();
        if (stale.length === 0) return;
        const revokeAll = () => {
          for (const url of stale) {
            try {
              URL.revokeObjectURL(url);
            } catch {
              // Ignore already-revoked blob URLs.
            }
          }
        };
        if (typeof setTimeout === "function") setTimeout(revokeAll, 1000);
        else revokeAll();
      };
    }, []);

    const enabledSkills = (state.botPlugins ?? []).filter(
      (p) => p.installed && p.enabled && p.kind === "skill",
    );
    const slashMatch = /^\/([a-z0-9-]*)$/i.exec(draft);
    const dollarMatch = slashMatch ? null : /(?:^|\s)\$([a-z0-9-]*)$/i.exec(draft);
    const builtinCommands = [
      {
        id: "cmd:clear",
        token: "/clear",
        name: "clear",
        summary: "Start a new thread (no summary on campaign/inbox; fresh chat on general)",
      },
      {
        id: "cmd:fresh",
        token: "/fresh",
        name: "fresh",
        summary: "Start the thread over from a targeted summary (optional next message)",
      },
      {
        id: "cmd:compact",
        token: "/compact",
        name: "compact",
        summary: "Summarize this thread and continue from the summary (optional focus)",
      },
      {
        id: "cmd:new",
        token: "/new",
        name: "new",
        summary: "Alias for /clear — start a new thread (optional next message)",
      },
      {
        id: "cmd:stop",
        token: "/stop",
        name: "stop",
        summary: "Stop the active Thermy turn on this thread",
      },
    ];
    const builtinNames = new Set(builtinCommands.map((c) => c.name));
    const dynamicPluginCommands = (
      Array.isArray(state.status?.commands) ? state.status.commands : []
    )
      .filter((c) => c && typeof c.name === "string" && c.name.trim())
      .map((c) => ({
        id: `plugin-cmd:${c.name.trim().toLowerCase()}`,
        token: `/${c.name.trim().toLowerCase()}`,
        name: c.name.trim().toLowerCase(),
        summary: String(c.description ?? "").trim() || "Plugin slash command",
      }))
      .filter((c) => !builtinNames.has(c.name));
    const allSlashCommands = [...builtinCommands, ...dynamicPluginCommands];

    const rawAutocompleteItems = slashMatch
      ? [
          ...allSlashCommands.filter((c) => c.name.includes(slashMatch[1].toLowerCase())),
          ...enabledSkills
            .filter((s) => s.name.toLowerCase().includes(slashMatch[1].toLowerCase()))
            .map((s) => ({
              id: s.id,
              token: `/${s.name}`,
              name: s.name,
              summary: s.summary,
            })),
        ]
      : dollarMatch
        ? enabledSkills
            .filter((s) => s.name.toLowerCase().includes(dollarMatch[1].toLowerCase()))
            .map((s) => ({
              id: s.id,
              token: `$${s.name}`,
              name: s.name,
              summary: s.summary,
            }))
        : [];
    const autocompleteItems = dismissedDraft === draft ? [] : rawAutocompleteItems;
    const clampedIdx =
      autocompleteItems.length > 0 ? Math.min(activeIdx, autocompleteItems.length - 1) : 0;

    useEffect(() => {
      setActiveIdx(0);
      navigatedRef.current = false;
      if (dismissedDraft !== null && dismissedDraft !== draft) {
        setDismissedDraft(null);
      }
    }, [draft]);

    useLayoutEffect(() => {
      const el = boxRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    }, [draft]);

    const applyAutocomplete = (item) => {
      if (!item) return;
      setDraft((cur) =>
        slashMatch
          ? cur.replace(/^\/[a-z0-9-]*$/i, `${item.token} `)
          : cur.replace(/\$[a-z0-9-]*$/i, `${item.token} `),
      );
      setActiveIdx(0);
      navigatedRef.current = false;
      boxRef.current?.focus();
    };

    const submit = () => {
      if (uploading || (!draft.trim() && attached.length === 0)) return;
      const text = draft;
      const files = attached
        .map((f) => {
          if (f?.previewUrl) revokePreviewUrl(f.previewUrl);
          return normalizeAttachment(f);
        })
        .filter(Boolean);
      setDraft("");
      setAttached([]);
      setDismissedDraft(null);
      onSend(text, files);
    };

    const handleKeyDown = (e) => {
      if (autocompleteItems.length > 0 && !e.nativeEvent?.isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          navigatedRef.current = true;
          setActiveIdx((cur) => (cur + 1) % autocompleteItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          navigatedRef.current = true;
          setActiveIdx((cur) => (cur - 1 + autocompleteItems.length) % autocompleteItems.length);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setDismissedDraft(draft);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          applyAutocomplete(autocompleteItems[clampedIdx]);
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          const exactTokenMatch = autocompleteItems.some(
            (item) => item.token.toLowerCase() === draft.trim().toLowerCase(),
          );
          if (navigatedRef.current || !exactTokenMatch) {
            e.preventDefault();
            applyAutocomplete(autocompleteItems[clampedIdx]);
            return;
          }
        }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) {
        e.preventDefault();
        submit();
      }
    };

    const attachFiles = async (rawFiles, source = "picker") => {
      const incoming = Array.from(rawFiles ?? []).filter(Boolean);
      if (incoming.length === 0) return;

      const availableSlots = Math.max(
        0,
        MAX_COMPOSER_ATTACHMENTS - (attachedRef.current.length + uploadingRef.current),
      );
      if (availableSlots <= 0) {
        store.update({
          sendingError: `You can attach up to ${MAX_COMPOSER_ATTACHMENTS} files per message.`,
        });
        return;
      }
      const batch = incoming.slice(0, availableSlots);
      if (incoming.length > batch.length) {
        store.update({
          sendingError: `Attached the first ${batch.length} file${batch.length === 1 ? "" : "s"} (limit is ${MAX_COMPOSER_ATTACHMENTS} per message).`,
        });
      } else {
        store.update({ sendingError: "" });
      }

      const usedNames = new Set(attachedRef.current.map((f) => attachmentDisplayName(f)));
      uploadingRef.current += batch.length;
      setUploadingCount((n) => n + batch.length);
      try {
        for (const file of batch) {
          let previewUrl;
          try {
            const nowMs = Date.now();
            const normalized = normalizeUploadFile(file, {
              source,
              nowMs,
              existingNames: usedNames,
            });
            const priorNames = [...usedNames];
            usedNames.add(normalized.name);
            const item = await store.uploadFile(file, {
              source,
              nowMs,
              existingNames: priorNames,
            });
            const resolvedType = item?.type || normalized.contentType;
            const resolvedName = item?.name || normalized.name;
            usedNames.add(resolvedName);
            if (
              isImageAttachment({ name: resolvedName, type: resolvedType }) &&
              typeof URL !== "undefined" &&
              typeof URL.createObjectURL === "function"
            ) {
              try {
                previewUrl = URL.createObjectURL(file);
                previewUrlsRef.current.add(previewUrl);
              } catch {
                previewUrl = undefined;
              }
            }
            const nextFile = {
              ...(item?.id ? { id: item.id } : {}),
              name: resolvedName,
              ...(resolvedType ? { type: resolvedType } : {}),
              ...(previewUrl ? { previewUrl } : {}),
            };
            setAttached((cur) => {
              const duplicate = cur.some((f) =>
                nextFile.id ? f?.id === nextFile.id : attachmentDisplayName(f) === nextFile.name,
              );
              if (duplicate) {
                if (previewUrl) revokePreviewUrl(previewUrl);
                return cur;
              }
              return [...cur, nextFile];
            });
          } catch (err) {
            if (previewUrl) revokePreviewUrl(previewUrl);
            store.update({ sendingError: errMsg(err) });
          } finally {
            uploadingRef.current = Math.max(0, uploadingRef.current - 1);
            setUploadingCount((n) => Math.max(0, n - 1));
          }
        }
      } finally {
        if (uploadingRef.current < 0) uploadingRef.current = 0;
      }
    };

    const handleFileChange = async (e) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0) return;
      await attachFiles(files, "picker");
    };

    const handlePaste = (e) => {
      if (!showAttach) return;
      const { files, shouldPreventDefault } = extractClipboardFiles(e.clipboardData);
      if (files.length === 0) return;
      if (shouldPreventDefault) e.preventDefault();
      void attachFiles(files, "paste");
    };

    const hasDraggedFiles = (e) => {
      const types = e.dataTransfer?.types;
      if (!types) return false;
      return typeof types.includes === "function"
        ? types.includes("Files")
        : Array.from(types).includes("Files");
    };

    const handleDragEnter = (e) => {
      if (!showAttach || !hasDraggedFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    };

    const handleDragOver = (e) => {
      if (!showAttach || !hasDraggedFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (!dragActive) setDragActive(true);
    };

    const handleDragLeave = () => {
      if (!showAttach) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragActive(false);
    };

    const handleDrop = (e) => {
      if (!showAttach) return;
      dragDepthRef.current = 0;
      setDragActive(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      e.preventDefault();
      void attachFiles(files, "drop");
    };

    return h(
      "form",
      {
        onSubmit: (e) => {
          e.preventDefault();
          submit();
        },
        onDragEnter: handleDragEnter,
        onDragOver: handleDragOver,
        onDragLeave: handleDragLeave,
        onDrop: handleDrop,
        className: "relative w-full",
      },
      showAttach &&
        h("input", {
          ref: fileInputRef,
          type: "file",
          multiple: true,
          className: "sr-only",
          "aria-label": "Upload file to Thermy Library",
          onChange: (e) => void handleFileChange(e),
        }),
      autocompleteItems.length > 0 &&
        h(
          "div",
          {
            role: "listbox",
            "aria-label": slashMatch ? "Commands and skills" : "Skills",
            "data-mg-surface": "popover",
            className:
              "absolute mb-1.5 overflow-hidden rounded-md border border-edge bg-popover p-1",
            style: {
              bottom: "100%",
              left: 0,
              right: 0,
              zIndex: 20,
              boxShadow: "var(--elev-dialog)",
            },
          },
          ...autocompleteItems.map((item, idx) =>
            h(
              "button",
              {
                key: item.id,
                type: "button",
                role: "option",
                "aria-selected": idx === clampedIdx ? "true" : "false",
                onMouseEnter: () => setActiveIdx(idx),
                onClick: () => applyAutocomplete(item),
                className: `flex w-full cursor-pointer items-baseline justify-between gap-3 rounded-sm px-2.5 py-1.5 text-left text-xs ${
                  idx === clampedIdx ? "bg-chosen" : "hover:bg-chosen"
                }`,
              },
              h("span", { className: "font-mono font-medium text-foreground" }, item.token),
              h("span", { className: "truncate text-quiet" }, item.summary),
            ),
          ),
        ),
      h(
        P.InputGroup,
        {
          "data-drop-active": dragActive ? "true" : undefined,
          className: `h-auto flex-wrap items-end rounded-md bg-background px-1 ${
            dragActive ? "border-brand-accent" : "border-edge"
          }`,
        },
        (attached.length > 0 || uploading) &&
          h(
            "div",
            {
              "data-testid": "thermy-composer-attachments",
              className: "flex w-full flex-wrap items-center gap-1.5 px-2 pt-2 pb-1",
              style: { order: -10000 },
            },
            ...attached.map((file, idx) => {
              const fileName = attachmentDisplayName(file);
              const fileKey = (typeof file === "object" && file?.id) || `${fileName}-${idx}`;
              const isImg = isImageAttachment(file);
              const thumbSrc =
                (typeof file === "object" && file?.previewUrl) ||
                (isImg && typeof file === "object" && file?.id
                  ? `/v1/plugins/thermy/library/${encodeURIComponent(file.id)}`
                  : "");
              return h(
                "span",
                {
                  key: fileKey,
                  "data-attachment-kind": isImg ? "image" : "file",
                  className:
                    "inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-muted px-1.5 py-1 text-xs text-foreground",
                },
                isImg && thumbSrc
                  ? h("img", {
                      src: thumbSrc,
                      alt: fileName,
                      width: 24,
                      height: 24,
                      className: "size-6 shrink-0 rounded-sm border border-border object-cover",
                    })
                  : isImg
                    ? ICONS.image(h, "size-3.5 shrink-0 text-quiet")
                    : ICONS.fileText(h, "size-3 shrink-0 text-quiet"),
                h("span", { className: "truncate font-mono", style: { maxWidth: 144 } }, fileName),
                h(
                  "button",
                  {
                    type: "button",
                    "aria-label": `Remove ${fileName}`,
                    onClick: () => {
                      if (typeof file === "object" && file?.previewUrl) {
                        revokePreviewUrl(file.previewUrl);
                      }
                      setAttached((cur) => cur.filter((_, i) => i !== idx));
                    },
                    className: "shrink-0 cursor-pointer text-quiet hover:text-foreground",
                  },
                  ICONS.x(h, "size-3"),
                ),
              );
            }),
            uploading &&
              h(
                "span",
                {
                  "data-testid": "thermy-composer-uploading",
                  className:
                    "inline-flex items-center gap-1.5 rounded-sm border border-border bg-surface-header px-2 py-1 text-xs text-soft",
                },
                uploadingCount > 1 ? `Uploading ${uploadingCount} files…` : "Uploading…",
              ),
          ),
        h(
          P.InputGroupAddon,
          {
            align: "inline-start",
            className: "gap-0.5 pb-1",
            style: { paddingLeft: 4, paddingBottom: 6 },
          },
          showAttach &&
            h(
              P.InputGroupButton,
              {
                type: "button",
                size: "icon-sm",
                disabled: uploading,
                "aria-label": "Attach file",
                title: uploading ? "Uploading…" : "Attach file or paste image",
                onClick: () => fileInputRef.current?.click(),
                className: "rounded-md text-soft hover:text-foreground",
              },
              ICONS.paperclip(h, "size-4"),
            ),
          h(PermissionModeButton, {
            mode: state.permissions?.mode ?? "ask",
            onPick: (next) => store.setPermissionMode({ mode: next }),
          }),
        ),
        h(P.InputGroupTextarea, {
          ref: boxRef,
          rows: 1,
          "data-thermy-composer": composerKind,
          "aria-label": placeholder,
          placeholder,
          value: draft,
          onChange: (e) => setDraft(e.target.value),
          onKeyDown: handleKeyDown,
          onPaste: handlePaste,
          className: "max-h-40 min-h-0 min-w-0 py-2.5 text-base sm:text-sm",
          style: { width: "auto" },
        }),
        h(
          P.InputGroupAddon,
          {
            align: "inline-end",
            className: "pr-1 pb-1",
            style: { paddingBottom: 6 },
          },
          streaming && onStop
            ? h(
                P.InputGroupButton,
                {
                  type: "button",
                  variant: "outline",
                  size: "icon-sm",
                  "aria-label": "Stop",
                  title: "Stop",
                  onClick: () => onStop(),
                  className: "rounded-md",
                },
                ICONS.square(h, "size-3.5"),
              )
            : h(
                P.InputGroupButton,
                {
                  type: "submit",
                  variant: "default",
                  size: "icon-sm",
                  disabled: uploading || (!draft.trim() && attached.length === 0),
                  "aria-label": "Send",
                  className: "rounded-md",
                },
                ICONS.arrowUp(h, "size-4"),
              ),
        ),
      ),
    );
  }

  function ThermyChatPane({
    state,
    routeContext,
    navigate,
    compact = false,
    showAttach = true,
    composerKind = "inline",
    placeholder,
    sessionMode = "workbench",
    scopeKind,
    scopeId,
    scopeLabel,
    pendingSwitchBanner = null,
  }) {
    const chatMod = useChatModule();
    const viewportRef = useRef(null);
    const isOverlay = sessionMode === "overlay";

    const isWorkbenchPending = !isOverlay && state.activeSessionId === "__workbench_pending__";
    const activeMeta = isOverlay
      ? state.overlaySessionId
        ? (state.sessions.find((s) => s.id === state.overlaySessionId) ?? null)
        : null
      : isWorkbenchPending
        ? null
        : (state.sessions.find((s) => s.id === state.activeSessionId) ??
          (state.activeSessionId && state.sessionDetails[state.activeSessionId]
            ? state.sessionDetails[state.activeSessionId]
            : null) ??
          state.sessions[0] ??
          null);
    const activeDetail = isOverlay
      ? state.overlaySessionId
        ? (state.sessionDetails[state.overlaySessionId] ??
          (activeMeta
            ? { ...activeMeta, turns: [] }
            : {
                id: state.overlaySessionId,
                title: scopeLabel || state.overlayScopeLabel || "Current chat",
                current: true,
                turns: [],
              }))
        : (state.sessionDetails.__overlay_pending__ ?? {
            id: "",
            title: scopeLabel || state.overlayScopeLabel || "Current chat",
            current: true,
            turns: [],
          })
      : isWorkbenchPending
        ? (state.sessionDetails.__workbench_pending__ ?? {
            id: "",
            title: "New conversation",
            current: true,
            turns: [],
          })
        : activeMeta
          ? (state.sessionDetails[activeMeta.id] ?? { ...activeMeta, turns: [] })
          : { id: "", title: "Current chat", current: true, turns: [] };

    const viewingPast = !isOverlay && Boolean(activeMeta && !activeMeta.current);
    const isNoModel = computeIsNoModel(state.status);
    const turns = activeDetail.turns ?? [];
    const empty = turns.length === 0;
    const isCompacted = Boolean(
      activeDetail.id &&
        (state.compactedSessionIds?.[activeDetail.id] || activeDetail.compactedFrom),
    );
    const openAsks = (state.permissions?.asks ?? []).filter(
      (a) => a.state === "open" && (!activeDetail.id || a.sessionId === activeDetail.id),
    );
    const hasSkills = (state.botPlugins ?? []).some(
      (p) => p.installed && p.enabled && p.kind === "skill",
    );
    const isStreaming = Boolean(
      state.streamingSessionId &&
        (state.streamingSessionId === activeDetail.id ||
          (isOverlay && !activeDetail.id && state.streamingSessionId === "__overlay_pending__") ||
          (isWorkbenchPending && state.streamingSessionId === "__workbench_pending__")),
    );

    useEffect(() => {
      const targetId = isOverlay ? state.overlaySessionId : activeMeta?.id;
      if (!targetId) return;
      store.connectStream(targetId);
      const existing = state.sessionDetails[targetId];
      const hasPendingTurn =
        Array.isArray(existing?.turns) && existing.turns.some((t) => t && !t.done);
      if (!existing || hasPendingTurn) {
        void store.loadSession(targetId);
      }
    }, [isOverlay, state.overlaySessionId, activeMeta?.id]);

    const prevCountRef = useRef(turns.length);
    useEffect(() => {
      const prev = prevCountRef.current;
      prevCountRef.current = turns.length;
      if (turns.length > prev && viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
      }
    }, [activeDetail.id, turns.length]);

    const maxW = compact ? "max-w-none" : "max-w-3xl";
    const padX = compact ? "px-3" : "px-4 sm:px-6";

    const composer = isNoModel
      ? null
      : h(
          "div",
          { className: `mx-auto w-full ${maxW} ${padX} ${compact ? "pb-3" : "pb-4"}` },
          state.sendingError &&
            h("div", { className: "mb-2" }, h(M.Wrong, { said: state.sendingError })),
          h(FxbotComposer, {
            state,
            composerKind,
            showAttach,
            streaming: isStreaming,
            onStop: () => void store.stopTurn(activeDetail.id),
            placeholder:
              placeholder ??
              (hasSkills
                ? "Message Thermy, / for commands, $ for skills"
                : "Message Thermy, or / for commands"),
            onSend: (text, files) =>
              void store.sendMessage(text, {
                target: isOverlay ? "overlay" : "workbench",
                routeContext,
                files,
                sessionId: activeDetail.id || undefined,
                ...(isOverlay
                  ? {
                      scopeKind: scopeKind || state.overlayScopeKind,
                      scopeId: (scopeId ?? state.overlayScopeId) || undefined,
                    }
                  : {}),
              }),
          }),
        );

    const asksBlock =
      openAsks.length > 0
        ? h(
            "div",
            { className: `mx-auto grid w-full ${maxW} gap-2 ${padX} pb-2.5` },
            ...openAsks.map((ask) =>
              h(PermissionCallCard, {
                key: ask.id,
                ask,
                compact,
                onResolve: (ans, note) => store.resolveAsk(ask.id, ans, note),
              }),
            ),
          )
        : null;

    const compactedNotice = isCompacted
      ? h(
          "div",
          {
            "data-testid": "thermy-compacted-notice",
            className:
              "flex items-center justify-center rounded-sm border border-border bg-surface-header/60 px-3 py-1.5 text-xs text-quiet",
          },
          "Conversation compacted — continuing with summary",
        )
      : null;

    const threadContent = h(
      "div",
      {
        className: `mx-auto flex w-full ${maxW} flex-col gap-5 ${padX} ${compact ? "py-3" : "py-5"}`,
      },
      compactedNotice,
      h(TurnsStream, { turns, chatMod, navigate }),
    );

    const effectiveOverlayScopeKind = scopeKind || state.overlayScopeKind;
    const isScopedOverlay =
      isOverlay &&
      (effectiveOverlayScopeKind === "campaign" || effectiveOverlayScopeKind === "page");
    const emptyHeading = isScopedOverlay
      ? scopeLabel ||
        state.overlayScopeLabel ||
        (effectiveOverlayScopeKind === "campaign" ? "Campaign thread" : "Page thread")
      : "Talk to Thermy";
    const emptySubtext = isScopedOverlay
      ? effectiveOverlayScopeKind === "campaign"
        ? "Dedicated thread for this campaign. Type /clear, /fresh, /compact or $ for a skill."
        : "Dedicated thread for this page. Type /clear, /fresh, /compact or $ for a skill."
      : "";

    return h(
      "div",
      { className: "flex min-h-0 min-w-0 flex-1 flex-col bg-transparent" },
      pendingSwitchBanner,
      viewingPast &&
        h(
          "div",
          { className: `flex flex-none items-center justify-between gap-2 ${padX} pt-2 pb-1` },
          h(
            "div",
            { className: "flex min-w-0 items-center gap-1.5 text-xs" },
            h(
              P.Button,
              {
                type: "button",
                variant: "ghost",
                size: "xs",
                onClick: () => {
                  const cur = state.sessions.find((s) => s.current) ?? state.sessions[0];
                  if (cur) void store.selectSession(cur.id);
                },
                className: "gap-1 text-soft hover:text-foreground",
              },
              ICONS.arrowLeft(h, "size-3.5"),
              h("span", null, "Current chat"),
            ),
            h("span", { "aria-hidden": "true", className: "text-quiet" }, "/"),
            h("span", { className: "truncate font-medium text-foreground" }, activeDetail.title),
            activeDetail.inboxItemId &&
              h(
                M.TextLink,
                {
                  href: `#/plugins/inbox?item=${encodeURIComponent(activeDetail.inboxItemId)}`,
                  onClick: (e) => {
                    store.update({ selectedInboxId: activeDetail.inboxItemId });
                    const target = `#/plugins/inbox?item=${encodeURIComponent(activeDetail.inboxItemId)}`;
                    if (navigate) {
                      e.preventDefault();
                      navigate(target);
                    }
                  },
                  className: "ml-2 shrink-0 text-xs",
                },
                "View in Inbox",
              ),
          ),
        ),
      isNoModel
        ? h(
            "div",
            {
              className: `flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center ${padX}`,
              style: { paddingBottom: "10dvh" },
            },
            h(ThermyAvatar, { size: compact ? "small" : "medium", asleep: true }),
            h(
              "div",
              { className: "flex max-w-sm flex-col gap-1" },
              h(
                "h2",
                { className: "text-base font-semibold tracking-tight text-foreground" },
                "Thermy has no provider",
              ),
              h(
                "p",
                { className: "text-sm text-soft" },
                state.status?.degradedReason ||
                  "Connect a model provider in Setup › Providers to start chatting.",
              ),
            ),
            h(
              M.Act,
              {
                look: "main",
                href: "#/setup/providers",
                onClick: (e) => {
                  if (navigate) {
                    e.preventDefault();
                    navigate("#/setup/providers");
                  }
                },
                className: "mt-1 h-8 px-3 text-xs",
              },
              "Open Providers",
            ),
          )
        : empty
          ? h(
              "div",
              {
                className: "flex min-h-0 flex-1 flex-col items-center justify-center gap-5",
                style: { paddingBottom: "12dvh" },
              },
              h(
                "div",
                { className: "flex flex-col items-center gap-3 px-4 text-center" },
                h(ThermyAvatar, { size: compact ? "small" : "medium" }),
                h(
                  "h2",
                  { className: "text-lg font-semibold tracking-tight text-foreground" },
                  emptyHeading,
                ),
                emptySubtext && h("p", { className: "max-w-xs text-xs text-soft" }, emptySubtext),
                compactedNotice,
              ),
              composer,
            )
          : h(
              Fragment,
              null,
              h(
                "div",
                { ref: viewportRef, className: "min-h-0 flex-1 overflow-y-auto" },
                threadContent,
              ),
              asksBlock,
              composer,
            ),
    );
  }

  return {
    useThermyState,
    useThermySelector,
    useViewportWidth,
    useChatModule,
    ThermyAvatar,
    ThermyNavGlyph,
    InboxUnreadBadge,
    TurnsStream,
    MarkdownText,
    PermissionCallCard,
    PermissionModeButton,
    FxbotComposer,
    ThermyChatPane,
    ThermyPageViewerHost,
  };
}

// =============================================================================
// Surface 1: Morning Desk Home (`home.main`)
// =============================================================================

function makeHomeSurface(rt, store, ui) {
  const { createElement: h, Fragment, useEffect } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const {
    useThermySelector,
    useViewportWidth,
    useChatModule,
    ThermyAvatar,
    MarkdownText,
    FxbotComposer,
    ThermyPageViewerHost,
  } = ui;

  function CompactRunList({ runs, blockedRunIds }) {
    if (!runs || runs.length === 0) {
      return h(
        "p",
        { className: "border-y py-3 text-xs text-soft" },
        "No runs yet. Ask Thermy to draft one or start a ",
        h(M.TextLink, { href: "#/campaigns/new" }, "new campaign"),
        ".",
      );
    }
    return h(
      M.HairlineList,
      null,
      ...runs.map((r) => {
        const tone = r.openNeedsCount || blockedRunIds?.has(r.runId) ? "needs" : runTone(r.status);
        const modeLabel =
          r.mode === "hill_climb" ? "Hill-climb" : r.mode === "research" ? "Research" : "Goal";
        const tokens = r.usage
          ? Math.max(0, r.usage.inputTokens ?? 0) + Math.max(0, r.usage.outputTokens ?? 0)
          : 0;
        return h(
          M.HairlineRow,
          {
            key: r.runId,
            href: `#/runs/${encodeURIComponent(r.runId)}`,
            className: "flex-col items-stretch gap-1 px-2.5 py-2.5",
          },
          h(
            "div",
            { className: "flex min-w-0 items-center justify-between gap-2" },
            h(
              "span",
              { className: "flex min-w-0 items-center gap-1.5" },
              h(M.Dot, { tone, className: "size-1.5" }),
              h(
                "span",
                { className: "truncate text-[13px] font-semibold text-foreground" },
                r.campaignName || r.runId,
              ),
            ),
            r.attemptsCount !== undefined &&
              h(
                "span",
                { className: "flex-none font-mono text-[11px] font-medium text-soft tabular-nums" },
                `${r.attemptsCount} att`,
              ),
          ),
          h(
            "div",
            { className: "flex min-w-0 items-center justify-between gap-2 text-xs text-quiet" },
            h(
              "span",
              { className: "truncate" },
              `${modeLabel} · ${String(r.status ?? "").replace(/_/g, " ")}`,
            ),
            tokens > 0 &&
              h(
                "span",
                { className: "flex-none font-mono text-[11px] tabular-nums" },
                `${formatTokens(tokens)} tok`,
              ),
          ),
        );
      }),
    );
  }

  return function ThermyHomeSurface({ slotCtx }) {
    const state = useThermySelector((s) => ({
      booted: s.booted,
      briefingLoaded: s.briefingLoaded,
      briefingRefreshing: s.briefingRefreshing,
      status: s.status,
      briefing: s.briefing,
      sessions: s.sessions,
      inbox: s.inbox,
      unreadCount: s.unreadCount,
      botPlugins: s.botPlugins,
      activeSessionId: s.activeSessionId,
      permissions: s.permissions,
      config: s.config,
      providers: s.providers,
      providerModelsById: s.providerModelsById,
      providerModelsLoading: s.providerModelsLoading,
      sendingError: s.sendingError,
    }));
    const chatMod = useChatModule();
    const vw = useViewportWidth();
    const isDesktop = vw >= 1024;
    const home = slotCtx.homeContext;

    useEffect(() => {
      void store.ensureSurface("home");
    }, []);

    if (!home) return slotCtx.renderDefault?.() ?? null;

    const openItems = (state.inbox ?? []).filter((i) => i.status === "open" && !i.archived);
    const unreadCount = state.unreadCount || openItems.filter((i) => i.unread).length;
    const isNoModel = computeIsNoModel(state.status, {
      enabledProviders: home?.enabledProviders,
      homeLoading: Boolean(home?.loading),
      homeError: Boolean(home?.error),
      providersError: Boolean(home?.providersError),
    });
    const briefingPending =
      !isNoModel &&
      !state.briefing &&
      (!state.booted || !state.briefingLoaded || Boolean(home?.loading));
    const briefingStatus = state.briefing?.status ?? "";
    const isUpdating = Boolean(state.briefingRefreshing || briefingStatus === "updating");
    const isFailed = briefingStatus === "failed";
    const isThermyWritten = state.briefing?.source === "thermy";
    const isLabQuiet =
      !isNoModel &&
      !briefingPending &&
      home.activeRuns.length === 0 &&
      openItems.length === 0 &&
      (state.briefing?.activeRunsCount ?? 0) === 0 &&
      (state.briefing?.openNeedsCount ?? 0) === 0;
    const hasSkills = (state.botPlugins ?? []).some(
      (p) => p.installed && p.enabled && p.kind === "skill",
    );
    const recentThreads = (state.sessions ?? []).filter((s) => (s.turnCount ?? 0) > 0).slice(0, 3);

    const openInboxItem = (itemId) => {
      store.update({ selectedInboxId: itemId });
      void store.updateInboxItems([itemId], { unread: false });
      const target = `#/plugins/inbox?item=${encodeURIComponent(itemId)}`;
      if (slotCtx.navigate) slotCtx.navigate(target);
      else window.location.hash = target;
    };

    const headlineText = isNoModel
      ? "Thermy has no provider"
      : state.briefing?.headline ||
        (isLabQuiet
          ? "All quiet across your lab."
          : openItems.length > 0
            ? `${openItems.length} ${openItems.length === 1 ? "decision waits" : "decisions wait"} in Inbox`
            : "Campaigns are running steadily");

    const narrativeText =
      state.briefing?.narrative ||
      state.briefing?.summary ||
      (isLabQuiet
        ? "No campaigns are running and your Inbox is clear. Describe what you want to optimize below, or start a new campaign."
        : "Active campaigns and open decisions are listed on the right.");

    const updatedRel = state.briefing?.updatedAt
      ? formatRelativeTime(state.briefing.updatedAt)
      : "";
    const updatedMetaLabel = updatedRel
      ? `Written by Thermy · Updated ${updatedRel === "Just now" ? "just now" : updatedRel}`
      : "Written by Thermy";

    const liftToThermyWithPrompt = (text, files) => {
      const trimmed = String(text ?? "").trim();
      const hasFiles = Array.isArray(files) && files.length > 0;
      if (!trimmed && !hasFiles) return;
      const isContextCommand = /^\/(?:compact|fresh|clear|new|stop)(?:\s|$)/i.test(trimmed);
      const screenSummary = [headlineText, narrativeText]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 4000);
      // Seed optimistic pending Workbench thread synchronously before navigating so #/plugins/thermy
      // renders immediately with the user's question & Thinking… while newSession + send run async.
      void store.sendMessage(text, {
        target: "workbench",
        files,
        ...(isContextCommand
          ? { sessionId: state.activeSessionId || undefined }
          : { startFresh: true }),
        routeContext: {
          hash: "#/home",
          label: "Home · Morning Desk",
          surface: "home",
          ...(screenSummary ? { screenSummary } : {}),
        },
      });
      if (slotCtx.navigate) slotCtx.navigate("#/plugins/thermy");
      else window.location.hash = "#/plugins/thermy";
    };

    const liftToThermySession = (sessionId) => {
      void store.selectSession(sessionId);
      if (slotCtx.navigate) slotCtx.navigate("#/plugins/thermy");
      else window.location.hash = "#/plugins/thermy";
    };

    const newCampaignBtn = h(
      M.Act,
      { href: "#/campaigns/new", className: "h-8 gap-1.5 px-3 text-xs" },
      ICONS.plus(h, "size-3.5"),
      "New campaign",
    );

    return h(
      M.Workbench,
      null,
      h(M.WorkbenchBar, { title: "Home", actions: newCampaignBtn }),
      h(
        "main",
        {
          "data-mg-surface": "pane",
          className: "flex min-h-0 flex-1 flex-col bg-background",
        },
        h(
          "div",
          {
            className: "flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row",
            style: isDesktop ? { overflow: "hidden" } : undefined,
          },
          // Left 2/3: Morning Desk Brief + Ignition Composer + Recent Threads
          h(
            "div",
            {
              className: "flex min-w-0 flex-col border-b bg-transparent lg:border-r lg:border-b-0",
              style: isDesktop ? { flex: 2, minHeight: 0, overflowY: "auto" } : undefined,
            },
            h(
              "div",
              {
                className:
                  "mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-8 px-5 py-8 sm:px-8",
              },
              h(
                "div",
                { className: "flex w-full flex-col gap-5" },
                h(
                  "div",
                  { className: "flex flex-col gap-3" },
                  h(
                    "div",
                    { className: "flex flex-col gap-2" },
                    h(
                      "div",
                      { className: "flex items-center justify-between gap-3" },
                      h(
                        "div",
                        { className: "flex min-w-0 items-center gap-2.5" },
                        h(ThermyAvatar, { size: "small", asleep: isNoModel }),
                        h(
                          "div",
                          {
                            className:
                              "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-quiet",
                          },
                          h("span", null, greetingForHour()),
                          !isNoModel &&
                            !briefingPending &&
                            !isLabQuiet &&
                            h(
                              Fragment,
                              null,
                              h("span", { "aria-hidden": "true" }, "·"),
                              isUpdating
                                ? h(
                                    "span",
                                    { "data-testid": "home-briefing-updating" },
                                    h(M.Status, { tone: "working" }, "Updating summary…"),
                                  )
                                : isThermyWritten
                                  ? h(
                                      "span",
                                      { "data-testid": "home-briefing-meta" },
                                      updatedMetaLabel,
                                    )
                                  : h(
                                      "span",
                                      { "data-testid": "home-briefing-meta" },
                                      "Live snapshot",
                                    ),
                            ),
                        ),
                      ),
                      !isNoModel &&
                        !briefingPending &&
                        !isLabQuiet &&
                        h(
                          P.Button,
                          {
                            type: "button",
                            variant: "ghost",
                            size: "xs",
                            "data-testid": "home-briefing-refresh",
                            disabled: isUpdating,
                            onClick: () => void store.triggerBriefingRefresh({ force: true }),
                            className: "shrink-0 gap-1.5 text-xs text-soft hover:text-foreground",
                            title: "Refresh Morning Desk summary",
                          },
                          ICONS.refreshCw(h, `size-3.5 ${isUpdating ? "animate-spin" : ""}`),
                          h("span", null, isUpdating ? "Updating" : "Refresh"),
                        ),
                    ),
                    briefingPending
                      ? P?.Skeleton
                        ? h(P.Skeleton, {
                            "data-testid": "thermy-briefing-headline-skeleton",
                            className: "h-6 w-48",
                          })
                        : h("div", {
                            "data-testid": "thermy-briefing-headline-skeleton",
                            className: "h-6 w-48 animate-pulse rounded-sm bg-muted",
                          })
                      : h(
                          "h2",
                          {
                            "data-testid": "home-briefing-headline",
                            className: "text-lg font-semibold tracking-tight text-foreground",
                          },
                          headlineText,
                        ),
                  ),
                  isNoModel
                    ? h(
                        "div",
                        { className: "flex flex-col items-start gap-3" },
                        h(
                          "p",
                          { className: "text-sm leading-relaxed text-soft" },
                          state.status?.degradedReason ||
                            "Connect a model provider in Setup › Providers so Thermy can summarize your lab overnight and explain Inbox holds in plain English.",
                        ),
                        h(
                          M.Act,
                          {
                            look: "main",
                            href: "#/setup/providers",
                            onClick: (e) => {
                              if (slotCtx.navigate) {
                                e.preventDefault();
                                slotCtx.navigate("#/setup/providers");
                              }
                            },
                            className: "h-8 px-3 text-xs",
                          },
                          "Open Providers",
                        ),
                      )
                    : briefingPending
                      ? h(
                          "div",
                          {
                            "data-testid": "thermy-briefing-skeleton",
                            className: "flex flex-col gap-2",
                          },
                          P?.Skeleton
                            ? h(P.Skeleton, {
                                className: "h-4 w-full",
                                style: { maxWidth: "32rem" },
                              })
                            : h("div", {
                                className: "h-4 w-full animate-pulse rounded-sm bg-muted",
                                style: { maxWidth: "32rem" },
                              }),
                          P?.Skeleton
                            ? h(P.Skeleton, { className: "h-4 w-full max-w-sm" })
                            : h("div", {
                                className: "h-4 w-full max-w-sm animate-pulse rounded-sm bg-muted",
                              }),
                        )
                      : h(
                          "div",
                          { className: "flex flex-col gap-3" },
                          h(
                            "div",
                            {
                              "data-testid": "home-briefing-narrative",
                              className:
                                "flex flex-col gap-3 text-sm leading-relaxed text-foreground",
                            },
                            h(MarkdownText, {
                              text: narrativeText,
                              chatMod,
                              navigate: slotCtx.navigate,
                            }),
                          ),
                          isFailed &&
                            h(
                              M.Callout,
                              {
                                tone: "needs",
                                "data-testid": "home-briefing-failed-callout",
                                title: "Morning Desk summary could not update",
                                action: h(
                                  P.Button,
                                  {
                                    type: "button",
                                    variant: "outline",
                                    size: "xs",
                                    "data-testid": "home-briefing-retry",
                                    disabled: isUpdating,
                                    onClick: () =>
                                      void store.triggerBriefingRefresh({ force: true }),
                                    className: "h-7 gap-1 px-2.5 text-xs",
                                  },
                                  ICONS.refreshCw(h, "size-3"),
                                  h("span", null, "Retry"),
                                ),
                              },
                              state.briefing?.error ||
                                "Showing a live deterministic snapshot instead.",
                            ),
                        ),
                ),
                !isNoModel &&
                  h(FxbotComposer, {
                    state,
                    composerKind: "inline",
                    showAttach: true,
                    placeholder: hasSkills
                      ? "Ask Thermy, / for commands, $ for skills"
                      : "Ask Thermy anything about your lab…",
                    onSend: (text, files) => void liftToThermyWithPrompt(text, files),
                  }),
              ),
              recentThreads.length > 0 &&
                h(
                  "section",
                  {
                    "aria-label": "Recent Thermy threads",
                    className: "flex w-full flex-col gap-2",
                  },
                  h(
                    "div",
                    { className: "flex items-baseline justify-between gap-2" },
                    h("h3", { className: "text-xs font-semibold text-quiet" }, "Recent threads"),
                    h(
                      "button",
                      {
                        type: "button",
                        onClick: () => slotCtx.navigate?.("#/plugins/thermy"),
                        className:
                          "cursor-pointer text-xs font-medium text-soft hover:text-foreground",
                      },
                      "All threads",
                    ),
                  ),
                  h(
                    M.HairlineList,
                    null,
                    ...recentThreads.map((s) =>
                      h(
                        M.HairlineRow,
                        {
                          key: s.id,
                          onClick: () => liftToThermySession(s.id),
                          className: "justify-between gap-3 px-2.5 py-2",
                        },
                        h(
                          "span",
                          {
                            className:
                              "min-w-0 flex-1 truncate text-[13px] font-medium text-foreground",
                          },
                          s.title,
                        ),
                        h(
                          "span",
                          { className: "shrink-0 font-mono text-[11px] text-quiet tabular-nums" },
                          formatRelativeTime(s.updatedAt),
                        ),
                      ),
                    ),
                  ),
                ),
            ),
          ),
          // Right 1/3: Active runs + Compact Inbox summary
          h(
            "aside",
            {
              "aria-label": "Active runs and inbox summary",
              className: "min-w-0 flex-none bg-surface-header/60",
              style: isDesktop ? { flex: 1, minHeight: 0, overflowY: "auto" } : undefined,
            },
            home.loading
              ? h("div", { className: "p-4" }, h(M.Loading, { what: "Loading workspace" }))
              : home.error
                ? h(
                    "div",
                    { className: "p-4" },
                    h(M.Failure, { said: home.error, again: home.onReload }),
                  )
                : h(
                    "div",
                    { className: "flex flex-col gap-6 p-4" },
                    home.actionError && h(M.Wrong, { said: home.actionError }),
                    !home.readinessDismissed &&
                      home.readinessMissing.length > 0 &&
                      h(
                        M.Callout,
                        {
                          tone: "neutral",
                          className: "px-3 py-2",
                          action: h(
                            M.Act,
                            {
                              type: "button",
                              look: "text",
                              onClick: home.onDismissReadiness,
                              className: "h-auto text-xs",
                            },
                            "Dismiss",
                          ),
                        },
                        h(
                          "span",
                          { className: "inline-flex flex-wrap items-center gap-1.5 text-xs" },
                          h("strong", { className: "font-semibold text-soft" }, "Finish setup"),
                          ...home.readinessMissing.map(([label, href]) =>
                            h(
                              Fragment,
                              { key: href },
                              h("span", { "aria-hidden": "true", className: "text-quiet" }, "·"),
                              h(M.TextLink, { href }, label),
                            ),
                          ),
                        ),
                      ),
                    h(
                      "section",
                      { "aria-label": "Active runs", className: "flex flex-col gap-2" },
                      h(
                        "div",
                        { className: "flex items-baseline justify-between gap-2" },
                        h(
                          "h2",
                          {
                            className:
                              "text-sm font-semibold tracking-tight text-foreground tabular-nums",
                          },
                          `Active runs (${home.activeRuns.length})`,
                        ),
                        h(
                          M.TextLink,
                          { href: "#/campaigns", className: "text-xs font-medium" },
                          "View all",
                        ),
                      ),
                      h(CompactRunList, {
                        runs: home.shownRuns,
                        blockedRunIds: home.blockedRunIds,
                      }),
                    ),
                    h(
                      "section",
                      { "aria-label": "Inbox summary", className: "flex flex-col gap-2" },
                      h(
                        "div",
                        { className: "flex items-baseline justify-between gap-2" },
                        h(
                          "div",
                          { className: "flex items-baseline gap-2" },
                          h(
                            "h2",
                            { className: "text-sm font-semibold tracking-tight text-foreground" },
                            "Inbox",
                          ),
                          h(
                            "span",
                            { className: "font-mono text-xs text-quiet tabular-nums" },
                            unreadCount > 0 ? `${unreadCount} unread` : `${openItems.length} open`,
                          ),
                        ),
                        h(
                          M.TextLink,
                          {
                            href: "#/plugins/inbox",
                            onClick: (e) => {
                              if (slotCtx.navigate) {
                                e.preventDefault();
                                slotCtx.navigate("#/plugins/inbox");
                              }
                            },
                            className: "text-xs font-medium",
                          },
                          "Open inbox",
                        ),
                      ),
                      openItems.length === 0
                        ? h(
                            "p",
                            { className: "border-y py-3 text-xs text-soft" },
                            "Inbox clear — nothing waiting on you.",
                          )
                        : h(
                            "div",
                            { "data-testid": "home-aside-inbox-list" },
                            h(
                              M.HairlineList,
                              null,
                              ...openItems.slice(0, 6).map((item) => {
                                const subj = resolveInboxRowHeadline(item);
                                const isInv =
                                  item.briefing?.status === "investigating" ||
                                  item.briefing?.status === "queued";
                                return h(
                                  M.HairlineRow,
                                  {
                                    key: item.id,
                                    onClick: () => openInboxItem(item.id),
                                    className:
                                      "flex-col items-stretch gap-1 px-2.5 py-2.5 text-left",
                                  },
                                  h(
                                    "div",
                                    {
                                      className: "flex min-w-0 items-center justify-between gap-2",
                                    },
                                    h(
                                      "span",
                                      { className: "flex min-w-0 items-center gap-1.5" },
                                      item.unread &&
                                        h(M.Dot, { tone: "needs", className: "size-1.5 shrink-0" }),
                                      h(
                                        "span",
                                        {
                                          className: `truncate text-[13px] ${
                                            item.unread
                                              ? "font-semibold text-foreground"
                                              : "font-medium text-soft"
                                          }`,
                                        },
                                        subj,
                                      ),
                                    ),
                                    h(
                                      "span",
                                      {
                                        className:
                                          "shrink-0 font-mono text-[11px] text-quiet tabular-nums",
                                      },
                                      formatRelativeTime(item.createdAt),
                                    ),
                                  ),
                                  h(
                                    "div",
                                    {
                                      className:
                                        "flex min-w-0 items-center justify-between gap-2 text-xs text-quiet",
                                    },
                                    h(
                                      "span",
                                      { className: "truncate" },
                                      `${item.campaignName} · ${item.kindLabel}`,
                                    ),
                                    isInv &&
                                      h(
                                        M.Status,
                                        { tone: "working", className: "shrink-0 text-[11px]" },
                                        "Explaining…",
                                      ),
                                  ),
                                );
                              }),
                            ),
                          ),
                    ),
                  ),
          ),
        ),
      ),
      h(ThermyPageViewerHost, { navigate: slotCtx.navigate }),
    );
  };
}

// =============================================================================
// Surface 2: Gmail-Style Inbox (`nav.item`, `#/plugins/inbox`)
// Main Inbox canvas ONLY — zero secondary folder/label sidebar!
// =============================================================================

function makeInboxScreen(rt, store, ui) {
  const { createElement: h, Fragment, useState, useEffect, useRef } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const {
    useThermyState,
    useViewportWidth,
    useChatModule,
    ThermyAvatar,
    TurnsStream,
    MarkdownText,
    PermissionCallCard,
    FxbotComposer,
    ThermyPageViewerHost,
  } = ui;

  function InvestigationStepsFold({ steps, durationMs, chatMod }) {
    const [open, setOpen] = useState(false);
    const tools = (steps ?? []).filter((s) => s && s.type === "tool");
    if (tools.length === 0) return null;
    const failed = tools.filter((t) => Boolean(t.error)).length;
    const durationLabel = formatBriefingDuration(durationMs);
    const desc = failed
      ? `${failed} failed`
      : durationLabel
        ? `Read-only · ${durationLabel}`
        : "Read-only checks";

    if (chatMod?.Trace && chatMod?.TraceCollapsible && chatMod?.TraceSteps) {
      return h(
        chatMod.Trace,
        null,
        h(
          chatMod.TraceCollapsible,
          { open, onOpenChange: setOpen },
          h(
            chatMod.TraceCollapsibleTrigger,
            null,
            h(
              chatMod.TraceLine,
              { status: failed ? "error" : undefined },
              h(
                chatMod.TraceIcon,
                null,
                failed ? ICONS.circleAlert(h, "size-3.5") : ICONS.circleCheck(h, "size-3.5"),
              ),
              h(chatMod.TraceTitle, null, `Investigation steps (${tools.length})`),
              h(chatMod.TraceDescription, null, desc),
            ),
          ),
          h(
            chatMod.TraceCollapsibleContent,
            null,
            h(chatMod.TraceSteps, { steps, toolLabels: THERMY_TOOL_LABELS }),
          ),
        ),
      );
    }

    return h(
      P.Collapsible,
      { open, onOpenChange: setOpen },
      h(
        "div",
        { className: "rounded-md border border-border bg-surface-header/40" },
        h(
          P.CollapsibleTrigger,
          { asChild: true },
          h(
            "button",
            {
              type: "button",
              className:
                "flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-soft transition-colors outline-none hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            },
            h(
              "span",
              { className: "inline-flex min-w-0 items-center gap-2" },
              failed ? ICONS.circleAlert(h, "size-3.5") : ICONS.circleCheck(h, "size-3.5"),
              h("span", { className: "truncate" }, `Investigation steps (${tools.length})`),
              h(
                "span",
                { className: "hidden font-mono text-[11px] font-normal text-quiet sm:inline" },
                `· ${desc}`,
              ),
            ),
            ICONS.chevronDown(
              h,
              `size-3.5 shrink-0 text-quiet transition-transform ${open ? "rotate-180" : ""}`,
            ),
          ),
        ),
        h(
          P.CollapsibleContent,
          null,
          h(
            "div",
            { className: "flex flex-col gap-1.5 border-t border-border px-3 py-2.5 text-xs" },
            ...tools.map((t, idx) => {
              const spec = lookupThermyToolLabel(t.name);
              const label = t.error ? (spec?.failed ?? t.name) : (spec?.done ?? t.name);
              return h(
                "div",
                { key: t.id || idx, className: "flex items-baseline justify-between gap-2" },
                h(
                  "span",
                  { className: "min-w-0 truncate text-foreground" },
                  label,
                  t.output ? h("span", { className: "ml-1.5 text-quiet" }, `— ${t.output}`) : null,
                ),
                typeof t.durationMs === "number" &&
                  h(
                    "span",
                    { className: "shrink-0 font-mono text-[11px] text-quiet tabular-nums" },
                    `${Math.round(t.durationMs)}ms`,
                  ),
              );
            }),
          ),
        ),
      ),
    );
  }

  function RawAlertContent({ item, chatMod, navigate, compact = false }) {
    const rawText = item.rawSummary || item.body || item.preview || "";
    return h(
      Fragment,
      null,
      h(
        "div",
        {
          className: compact
            ? "text-xs leading-relaxed text-soft"
            : "text-sm leading-relaxed text-foreground",
        },
        h(MarkdownText, { text: rawText, chatMod, navigate }),
      ),
      item.evidenceCode &&
        h(
          "div",
          { className: compact ? "grid gap-1" : "grid gap-1.5" },
          item.evidenceLabel &&
            h(
              "span",
              { className: `font-mono text-quiet ${compact ? "text-[11px]" : "text-xs"}` },
              item.evidenceLabel,
            ),
          h(
            "pre",
            {
              className: `m-0 overflow-x-auto rounded-md border border-border bg-muted/60 px-3 font-mono text-xs leading-relaxed text-foreground ${
                compact ? "py-2" : "py-2.5"
              }`,
            },
            item.evidenceCode,
          ),
        ),
      item.footnote &&
        h(
          "p",
          { className: compact ? "text-[11px] text-quiet" : "text-xs text-quiet" },
          item.footnote,
        ),
      item.id &&
        h(
          "div",
          {
            "data-testid": "inbox-item-id-meta",
            className:
              "flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 pt-2 font-mono text-[11px] text-quiet",
          },
          h("span", null, "ID:"),
          h("code", { className: "select-all break-all text-soft" }, item.id),
        ),
    );
  }

  function OriginalTechnicalAlertBlock({ item, defaultExpanded, chatMod, navigate }) {
    const [open, setOpen] = useState(defaultExpanded);
    useEffect(() => {
      setOpen(defaultExpanded);
    }, [item.id, defaultExpanded]);

    if (defaultExpanded) {
      return h(
        "div",
        {
          "data-testid": "inbox-raw-alert-expanded",
          className:
            "flex flex-col gap-2.5 rounded-md border border-border bg-surface-header/40 px-3.5 py-3",
        },
        h(
          "div",
          { className: "flex flex-wrap items-center justify-between gap-2" },
          h(
            "span",
            { className: "font-mono text-[11px] font-medium text-quiet" },
            "Original technical alert",
          ),
          h("span", { className: "font-mono text-[11px] text-quiet" }, item.kindLabel),
        ),
        h(RawAlertContent, { item, chatMod, navigate, compact: false }),
      );
    }

    return h(
      P.Collapsible,
      { open, onOpenChange: setOpen },
      h(
        "div",
        {
          "data-testid": "inbox-raw-alert-collapsible",
          className: "rounded-md border border-border bg-surface-header/40",
        },
        h(
          P.CollapsibleTrigger,
          { asChild: true },
          h(
            "button",
            {
              type: "button",
              className:
                "flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-soft transition-colors outline-none hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            },
            h(
              "span",
              { className: "inline-flex min-w-0 items-center gap-2" },
              ICONS.fileText(h, "size-3.5 shrink-0 text-quiet"),
              h("span", { className: "truncate" }, "Original technical alert"),
              h(
                "span",
                { className: "hidden font-mono text-[11px] font-normal text-quiet sm:inline" },
                "· verbatim flag & evidence",
              ),
            ),
            ICONS.chevronDown(
              h,
              `size-3.5 shrink-0 text-quiet transition-transform ${open ? "rotate-180" : ""}`,
            ),
          ),
        ),
        h(
          P.CollapsibleContent,
          null,
          h(
            "div",
            { className: "flex flex-col gap-2.5 border-t border-border px-3 py-2.5" },
            h(RawAlertContent, { item, chatMod, navigate, compact: true }),
          ),
        ),
      ),
    );
  }

  return function ThermyInboxScreen({ navigate, query }) {
    const state = useThermyState();
    const chatMod = useChatModule();
    const vw = useViewportWidth();
    const isMd = vw >= 768;
    const isLg = vw >= 1024;
    const isSm = vw >= 640;

    const [queryItemId, setQueryItemId] = useState(() => parseInboxItemQuery(query));
    const lastAppliedQueryRef = useRef(queryItemId);

    const [folder, setFolder] = useState("inbox");
    const [searchQuery, setSearchQuery] = useState("");
    const [layoutMode, setLayoutMode] = useState("list");
    const [openThreadId, setOpenThreadId] = useState(() => queryItemId || null);
    const [checkedIds, setCheckedIds] = useState(() => new Set());
    const [activeRowId, setActiveRowId] = useState(null);
    const [resolvingKey, setResolvingKey] = useState("");
    const [copiedKind, setCopiedKind] = useState("");
    const copyTimerRef = useRef(null);

    const triggerCopy = (kind, value) => {
      if (!value) return;
      void copyTextToClipboard(value).then((ok) => {
        if (!ok) return;
        setCopiedKind(kind);
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKind("");
        }, 1800);
      });
    };

    useEffect(() => {
      return () => {
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      };
    }, []);

    const syncInboxHash = (itemId, { replace = false } = {}) => {
      const nextId = typeof itemId === "string" ? itemId.trim() : "";
      const target = buildInboxItemHash(nextId);
      lastAppliedQueryRef.current = nextId;
      setQueryItemId(nextId);
      if (typeof window !== "undefined") {
        if (window.location.hash === target) return;
        if (replace && typeof window.history?.replaceState === "function") {
          window.history.replaceState(
            window.history.state,
            "",
            `${window.location.pathname}${window.location.search}${target}`,
          );
          return;
        }
      }
      if (navigate) navigate(target);
      else if (typeof window !== "undefined") window.location.hash = target;
    };

    const closeThread = () => {
      const closingId = openThreadId || state.selectedInboxId || "";
      setOpenThreadId(null);
      if (
        closingId &&
        (state.selectedInboxId === closingId || Boolean(state.inboxDetailErrorById?.[closingId]))
      ) {
        store.update({ selectedInboxId: "" });
      }
      syncInboxHash("");
    };

    useEffect(() => {
      void store.ensureSurface("inbox");
    }, []);

    useEffect(() => {
      const next = parseInboxItemQuery(query);
      if (next !== queryItemId) setQueryItemId(next);
    }, [query]);

    useEffect(() => {
      if (typeof window === "undefined") return undefined;
      const onHash = () => {
        const next = parseInboxItemQuery();
        setQueryItemId(next);
      };
      window.addEventListener("hashchange", onHash);
      return () => window.removeEventListener("hashchange", onHash);
    }, []);

    useEffect(() => {
      if (lastAppliedQueryRef.current === queryItemId) return;
      lastAppliedQueryRef.current = queryItemId;
      if (!queryItemId) {
        setOpenThreadId(null);
        return;
      }
      setOpenThreadId(queryItemId);
      store.update({ selectedInboxId: queryItemId });
    }, [queryItemId]);

    const effectiveLayout = isMd ? layoutMode : "list";
    const allItems = state.inbox ?? [];
    const inboxItems = allItems.filter((i) => !i.archived && i.status === "open");
    const unreadInboxCount = inboxItems.filter((i) => i.unread).length;
    const starredCount = allItems.filter((i) => i.starred).length;
    const doneCount = allItems.filter((i) => i.status === "resolved" || i.archived).length;

    const q = searchQuery.trim().toLowerCase();
    const filtered = allItems.filter((item) => {
      if (folder === "inbox" && (item.archived || item.status !== "open")) return false;
      if (folder === "starred" && !item.starred) return false;
      if (folder === "done" && item.status !== "resolved" && !item.archived) return false;
      if (q) {
        const hay =
          `${item.id ?? ""} ${item.runId ?? ""} ${item.briefing?.headline ?? ""} ${item.subject ?? ""} ${item.rawSummary ?? ""} ${item.preview ?? ""} ${item.body ?? ""} ${item.campaignName ?? ""} ${item.kindLabel ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const validSelectedInboxId =
      state.selectedInboxId &&
      !state.inboxDetailErrorById?.[state.selectedInboxId] &&
      (allItems.some((i) => i.id === state.selectedInboxId) ||
        Boolean(state.inboxDetailsById?.[state.selectedInboxId]?.item))
        ? state.selectedInboxId
        : null;
    const activeThreadId =
      effectiveLayout === "split"
        ? (openThreadId ?? validSelectedInboxId ?? filtered[0]?.id ?? null)
        : openThreadId;
    const selected = activeThreadId
      ? (allItems.find((i) => i.id === activeThreadId) ??
        state.inboxDetailsById?.[activeThreadId]?.item ??
        null)
      : null;
    const selectedIdx = selected ? filtered.findIndex((i) => i.id === selected.id) : -1;
    const activeDetailLoading = Boolean(
      activeThreadId &&
        (state.inboxDetailLoadingById?.[activeThreadId] ||
          (!selected && !state.inboxLoaded && !state.inboxDetailErrorById?.[activeThreadId])),
    );
    const activeDetailError = activeThreadId
      ? state.inboxDetailErrorById?.[activeThreadId] || ""
      : "";

    useEffect(() => {
      setCopiedKind("");
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }, [selected?.id]);

    useEffect(() => {
      if (!activeThreadId) return;
      void store.loadInboxDetail(activeThreadId);
    }, [activeThreadId, selected?.briefing?.status, selected?.briefing?.updatedAt]);

    useEffect(() => {
      if (
        queryItemId &&
        selected &&
        selected.id === queryItemId &&
        folder === "inbox" &&
        (selected.archived || selected.status !== "open")
      ) {
        setFolder("all");
      }
    }, [queryItemId, selected?.id, selected?.archived, selected?.status, folder]);

    const activeSessionId = selected?.sessionId || selected?.briefing?.sessionId || "";
    const linkedSession = activeSessionId
      ? state.sessionDetails[activeSessionId]
      : selected && state.inboxPendingItemId === selected.id
        ? state.sessionDetails.__inbox_pending__
        : undefined;

    const isNoModel = computeIsNoModel(state.status);
    const rawBriefStatus = selected?.briefing?.status ?? "none";
    const briefState =
      rawBriefStatus === "ready" && selected?.briefing?.bodyMarkdown
        ? "ready"
        : rawBriefStatus === "investigating" || rawBriefStatus === "queued"
          ? "investigating"
          : rawBriefStatus === "failed"
            ? "failed"
            : isNoModel || selected?.briefing?.skipReason === "no_provider"
              ? "no_model"
              : "disabled";
    const isRefreshingSelected = Boolean(selected?.id && state.inboxRefreshingById?.[selected.id]);

    const detailEntry = selected?.id ? state.inboxDetailsById?.[selected.id] : null;
    const allSessionTurns = Array.isArray(linkedSession?.turns) ? linkedSession.turns : [];
    const briefingTurnId = selected?.briefing?.turnId || "";
    const briefingTurn = briefingTurnId
      ? allSessionTurns.find((t) => t && t.id === briefingTurnId)
      : briefState === "investigating" && state.inboxPendingItemId !== selected?.id
        ? allSessionTurns.find((t) => t && !t.done)
        : null;
    const liveBriefingSteps = Array.isArray(briefingTurn?.steps)
      ? briefingTurn.steps.map((s, idx) => normalizeTraceStep(s, idx)).filter(Boolean)
      : [];
    const readyInvestigationSteps = normalizeInvestigationSteps(
      detailEntry?.investigationSteps,
      briefingTurn?.steps,
    );
    const sessionFollowUpTurns = allSessionTurns.filter((t) => {
      if (!t) return false;
      if (briefingTurnId && t.id === briefingTurnId) return false;
      if (!briefingTurnId && briefingTurn && t.id === briefingTurn.id) return false;
      return true;
    });
    const fallbackReplies =
      sessionFollowUpTurns.length === 0 && Array.isArray(detailEntry?.replies)
        ? detailEntry.replies
            .filter((r) => r && (r.userText || r.reply))
            .map((r, idx) => ({
              id: r.id || `reply_${idx}`,
              userText: r.userText,
              reply: r.reply,
              done: true,
              createdAt: r.createdAt,
            }))
        : [];
    const followUpTurns = sessionFollowUpTurns.length > 0 ? sessionFollowUpTurns : fallbackReplies;

    const isInboxStreaming = Boolean(
      (selected?.sessionId &&
        state.streamingSessionId === selected.sessionId &&
        briefState !== "investigating") ||
        (!selected?.sessionId &&
          state.inboxPendingItemId === selected?.id &&
          state.streamingSessionId === "__inbox_pending__") ||
        followUpTurns.some((t) => t && !t.done),
    );

    useEffect(() => {
      if (!selected?.sessionId) return;
      store.connectStream(selected.sessionId);
      const existing = state.sessionDetails[selected.sessionId];
      const hasPendingTurn =
        Array.isArray(existing?.turns) && existing.turns.some((t) => t && !t.done);
      if (!existing || hasPendingTurn) {
        void store.loadSession(selected.sessionId);
      }
    }, [selected?.sessionId]);

    useEffect(() => {
      const briefSid = selected?.briefing?.sessionId;
      if (!briefSid || briefSid === selected?.sessionId) return;
      store.connectStream(briefSid);
      const existing = state.sessionDetails[briefSid];
      const hasPendingTurn =
        Array.isArray(existing?.turns) && existing.turns.some((t) => t && !t.done);
      if (!existing || hasPendingTurn) {
        void store.loadSession(briefSid);
      }
    }, [selected?.briefing?.sessionId, selected?.sessionId]);

    const openAsks = activeSessionId
      ? (state.permissions?.asks ?? []).filter(
          (a) => a.state === "open" && a.sessionId === activeSessionId,
        )
      : [];

    const visibleIds = filtered.map((i) => i.id);
    const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => checkedIds.has(id));
    const someVisibleChecked = visibleIds.some((id) => checkedIds.has(id));

    const displaySubject = (item) =>
      item?.briefing?.status === "ready" && item.briefing.headline
        ? item.briefing.headline
        : item?.subject || "";

    const openThread = (item) => {
      store.update({ selectedInboxId: item.id });
      if (item.unread) void store.updateInboxItems([item.id], { unread: false });
      setOpenThreadId(item.id);
      syncInboxHash(item.id);
    };

    const toggleCheck = (id) => {
      setCheckedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const toggleSelectAll = () => {
      setCheckedIds((prev) => {
        if (allVisibleChecked) {
          const next = new Set(prev);
          for (const id of visibleIds) next.delete(id);
          return next;
        }
        return new Set([...prev, ...visibleIds]);
      });
    };

    const runBulk = async (patch) => {
      const ids = Array.from(checkedIds);
      setCheckedIds(new Set());
      await store.updateInboxItems(ids, patch);
    };

    const openLinkedInThermy = (sessionId) => {
      void store.selectSession(sessionId);
      if (navigate) navigate("#/plugins/thermy");
      else window.location.hash = "#/plugins/thermy";
    };

    const showThreadFull = effectiveLayout === "list" && Boolean(activeThreadId);
    const showListPane = effectiveLayout === "split" || !showThreadFull;
    const showDetailPane = effectiveLayout === "split" || showThreadFull;

    const folderItems = [
      { id: "inbox", label: "Inbox", count: unreadInboxCount || inboxItems.length },
      { id: "starred", label: "Starred", count: starredCount || undefined },
      { id: "done", label: "Done", count: doneCount || undefined },
      { id: "all", label: "All", count: allItems.length || undefined },
    ];

    return h(
      M.Workbench,
      null,
      h(M.WorkbenchBar, {
        title: "Inbox",
        meta: h(
          "span",
          { className: "flex items-center gap-1.5" },
          h("span", null, `${unreadInboxCount} unread`),
          h("span", { "aria-hidden": "true" }, "·"),
          h("span", null, `${inboxItems.length} in inbox`),
        ),
        actions: h(
          "div",
          { className: "flex items-center gap-1.5" },
          isMd &&
            h(
              "div",
              {
                className:
                  "flex items-center rounded-md border border-border bg-surface-header/60 p-0.5",
              },
              h(
                "button",
                {
                  type: "button",
                  onClick: () => {
                    setLayoutMode("list");
                    closeThread();
                  },
                  "aria-label": "Gmail list view",
                  "aria-pressed": layoutMode === "list",
                  className: `inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs transition-colors ${
                    layoutMode === "list"
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-soft hover:text-foreground"
                  }`,
                },
                ICONS.list(h, "size-3.5"),
                h("span", null, "List"),
              ),
              h(
                "button",
                {
                  type: "button",
                  onClick: () => {
                    setLayoutMode("split");
                    const fallbackId = openThreadId || state.selectedInboxId || filtered[0]?.id;
                    if (fallbackId) syncInboxHash(fallbackId, { replace: true });
                  },
                  "aria-label": "Split reading pane",
                  "aria-pressed": layoutMode === "split",
                  className: `inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs transition-colors ${
                    layoutMode === "split"
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-soft hover:text-foreground"
                  }`,
                },
                ICONS.columns(h, "size-3.5"),
                h("span", null, "Split"),
              ),
            ),
          unreadInboxCount > 0 &&
            h(
              P.Button,
              {
                type: "button",
                variant: "ghost",
                size: "sm",
                onClick: () =>
                  void store.updateInboxItems(
                    inboxItems.filter((i) => i.unread).map((i) => i.id),
                    { unread: false },
                  ),
                className: "h-7 rounded-md px-2.5 text-xs text-soft hover:text-foreground",
              },
              "Mark all read",
            ),
        ),
      }),
      h(
        "div",
        {
          "data-mg-surface": "pane",
          className: "flex min-h-0 flex-1 overflow-hidden bg-background",
        },
        showListPane &&
          h(
            "div",
            {
              "aria-label": "Inbox messages",
              className: `flex min-h-0 min-w-0 flex-col bg-transparent ${
                effectiveLayout === "split" ? "flex-none border-r" : "flex-1"
              }`,
              style: effectiveLayout === "split" ? { width: isLg ? 420 : 380 } : undefined,
            },
            // Inline Inbox / Starred / Done / All tabs + Search Bar
            h(
              "div",
              {
                className:
                  "flex flex-none flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 sm:px-4",
              },
              h(M.Tabs, {
                label: "Filter inbox",
                bare: true,
                chosen: folder,
                onChoose: (id) => {
                  setFolder(id);
                  closeThread();
                  setCheckedIds(new Set());
                },
                tabs: folderItems.map((f) => ({
                  id: f.id,
                  label: f.label,
                  ...(f.count !== undefined && f.count > 0 ? { count: f.count } : {}),
                })),
              }),
              h(
                "div",
                {
                  className: "relative flex w-full items-center",
                  style: isSm ? { width: isLg ? 300 : 240 } : undefined,
                },
                h(
                  "span",
                  {
                    className: "pointer-events-none absolute left-2.5 text-quiet",
                    "aria-hidden": "true",
                  },
                  ICONS.search(h, "size-3.5"),
                ),
                h(P.Input, {
                  value: searchQuery,
                  onChange: (e) => setSearchQuery(e.target.value),
                  placeholder: "Search inbox…",
                  "aria-label": "Search inbox",
                  className: "h-7 bg-surface-header/60 pl-8 text-base sm:text-xs",
                  style: { paddingRight: 32 },
                }),
                searchQuery &&
                  h(
                    "button",
                    {
                      type: "button",
                      "aria-label": "Clear search",
                      onClick: () => setSearchQuery(""),
                      className: "absolute right-2 cursor-pointer text-quiet hover:text-foreground",
                    },
                    ICONS.x(h, "size-3.5"),
                  ),
              ),
            ),
            // Bulk Selection & Action Toolbar
            h(
              "div",
              {
                className:
                  "flex flex-none items-center justify-between gap-2 border-b bg-surface-header/60 px-3 py-1.5 sm:px-4",
              },
              h(
                "div",
                { className: "flex items-center gap-2" },
                h(P.Checkbox, {
                  checked: allVisibleChecked,
                  onCheckedChange: () => toggleSelectAll(),
                  "aria-label": "Select all messages",
                }),
                someVisibleChecked
                  ? h(
                      "div",
                      { className: "flex items-center gap-1" },
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          onClick: () => void runBulk({ archived: true }),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        ICONS.archive(h, "size-3.5"),
                        h("span", null, "Done"),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          onClick: () => void runBulk({ unread: false }),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        ICONS.mailOpen(h, "size-3.5"),
                        h("span", null, "Read"),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          onClick: () => void runBulk({ unread: true }),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        ICONS.mail(h, "size-3.5"),
                        h("span", null, "Unread"),
                      ),
                    )
                  : h(
                      "span",
                      { className: "text-xs text-quiet" },
                      folderItems.find((f) => f.id === folder)?.label,
                    ),
              ),
              h(
                "span",
                { className: "font-mono text-[11px] text-quiet tabular-nums" },
                `${filtered.length === 0 ? "0" : `1–${filtered.length}`} of ${filtered.length}`,
              ),
            ),
            // Rows
            h(
              "div",
              { className: "min-h-0 flex-1 overflow-y-auto" },
              filtered.length === 0
                ? h(
                    "div",
                    {
                      className:
                        "flex flex-col items-center justify-center gap-2 px-4 py-8 text-center",
                    },
                    ICONS.inbox(h, "size-6 text-quiet"),
                    h("p", { className: "text-sm font-medium text-foreground" }, "All caught up"),
                    h(
                      "p",
                      { className: "text-xs text-soft" },
                      `No messages match this view${searchQuery ? ` for “${searchQuery}”` : ""}.`,
                    ),
                  )
                : h(
                    "div",
                    { className: "divide-y divide-border" },
                    ...filtered.map((item) => {
                      const isChecked = checkedIds.has(item.id);
                      const isSelected = effectiveLayout === "split" && selected?.id === item.id;
                      const isRowActive = activeRowId === item.id;
                      const isRowInvestigating =
                        item.briefing?.status === "investigating" ||
                        item.briefing?.status === "queued";
                      const thread = item.sessionId ? state.sessionDetails[item.sessionId] : null;
                      const replyCount = (thread?.turns ?? []).filter(
                        (t) => t && (!item.briefing?.turnId || t.id !== item.briefing.turnId),
                      ).length;
                      const rowSubject = displaySubject(item);

                      return h(
                        "div",
                        {
                          key: item.id,
                          "data-testid": `inbox-row-${item.id}`,
                          onMouseEnter: () => setActiveRowId(item.id),
                          onMouseLeave: () =>
                            setActiveRowId((cur) => (cur === item.id ? null : cur)),
                          onFocus: () => setActiveRowId(item.id),
                          onBlur: (e) => {
                            if (!e.currentTarget.contains(e.relatedTarget)) {
                              setActiveRowId((cur) => (cur === item.id ? null : cur));
                            }
                          },
                          className: `group flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors sm:px-4 ${
                            isSelected
                              ? "bg-chosen shadow-[inset_2px_0_0_var(--brand-accent)]"
                              : isChecked
                                ? "bg-chosen"
                                : item.unread
                                  ? "bg-card hover:bg-muted/60"
                                  : "bg-transparent hover:bg-muted/60"
                          }`,
                        },
                        // Sibling 1: Checkbox + Star
                        h(
                          "div",
                          { className: "flex shrink-0 items-center gap-2" },
                          h(P.Checkbox, {
                            checked: isChecked,
                            onCheckedChange: () => toggleCheck(item.id),
                            "aria-label": `Select ${rowSubject}`,
                          }),
                          h(
                            "button",
                            {
                              type: "button",
                              "aria-label": item.starred ? "Unstar message" : "Star message",
                              onClick: () =>
                                void store.updateInboxItems([item.id], { starred: !item.starred }),
                              className: `cursor-pointer rounded-sm p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                item.starred ? "text-needs" : "text-quiet hover:text-foreground"
                              }`,
                            },
                            ICONS.star(h, "size-3.5", Boolean(item.starred)),
                          ),
                        ),
                        // Sibling 2: Row subject/body button (zero nested interactive controls)
                        h(
                          "button",
                          {
                            type: "button",
                            onClick: () => openThread(item),
                            className: `flex min-w-0 flex-1 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              effectiveLayout === "list"
                                ? "flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3"
                                : "flex-col gap-0.5"
                            }`,
                          },
                          h(
                            "div",
                            {
                              className: "flex min-w-0 items-center gap-1.5",
                              style:
                                effectiveLayout === "list" && isSm
                                  ? { width: 192, flexShrink: 0 }
                                  : undefined,
                            },
                            item.unread &&
                              h(M.Dot, { tone: "needs", className: "size-1.5 shrink-0" }),
                            h(
                              "span",
                              {
                                className: `truncate text-[13px] ${
                                  item.unread
                                    ? "font-semibold text-foreground"
                                    : "font-normal text-soft"
                                }`,
                              },
                              "Thermy",
                            ),
                            replyCount > 0 &&
                              h(
                                "span",
                                { className: "shrink-0 font-mono text-[11px] text-quiet" },
                                `(${replyCount + 1})`,
                              ),
                            h(
                              "span",
                              { className: "truncate font-mono text-[11px] text-quiet" },
                              `· ${item.campaignName}`,
                            ),
                          ),
                          h(
                            "div",
                            {
                              className:
                                "flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden",
                            },
                            h(
                              P.Badge,
                              {
                                variant: "outline",
                                className:
                                  "hidden shrink-0 px-1.5 text-[10px] font-medium text-soft sm:inline-flex",
                              },
                              item.kindLabel,
                            ),
                            isRowInvestigating &&
                              h(
                                M.Status,
                                {
                                  tone: "working",
                                  className: "shrink-0 text-[11px] font-medium",
                                },
                                "Explaining…",
                              ),
                            h(
                              "span",
                              {
                                className: `truncate text-[13px] ${
                                  item.unread
                                    ? "font-semibold text-foreground"
                                    : "font-normal text-soft"
                                }`,
                              },
                              rowSubject,
                            ),
                            effectiveLayout === "list" &&
                              item.preview &&
                              h(
                                "span",
                                {
                                  className:
                                    "hidden min-w-0 flex-1 truncate text-xs text-quiet sm:inline",
                                },
                                `— ${item.preview}`,
                              ),
                          ),
                        ),
                        // Sibling 3: Right status / keyboard & hover quick actions / timestamp
                        h(
                          "div",
                          {
                            className: "relative flex shrink-0 items-center justify-end gap-1.5",
                            style: { minWidth: 52 },
                          },
                          h(
                            "div",
                            {
                              className: "flex items-center gap-1.5 transition-opacity",
                              style: { opacity: isRowActive ? 0 : 1 },
                            },
                            item.status === "resolved" &&
                              item.resolvedLabel &&
                              isLg &&
                              h(
                                "span",
                                { className: "font-mono text-[11px] text-good" },
                                item.resolvedLabel,
                              ),
                            h(
                              "span",
                              {
                                className: `font-mono text-[11px] tabular-nums ${
                                  item.unread ? "font-semibold text-foreground" : "text-quiet"
                                }`,
                              },
                              formatRelativeTime(item.createdAt),
                            ),
                          ),
                          h(
                            "div",
                            {
                              "data-inbox-row-actions": "",
                              className:
                                "absolute right-0 flex items-center gap-0.5 transition-opacity",
                              style: {
                                opacity: isRowActive ? 1 : 0,
                                pointerEvents: isRowActive ? "auto" : "none",
                              },
                            },
                            h(
                              "button",
                              {
                                type: "button",
                                title: item.archived ? "Move to Inbox" : "Mark done",
                                "aria-label": item.archived ? "Move to Inbox" : "Mark done",
                                onClick: () =>
                                  void store.updateInboxItems([item.id], {
                                    archived: !item.archived,
                                  }),
                                className:
                                  "cursor-pointer rounded-sm p-1 text-soft outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                              },
                              ICONS.archive(h, "size-3.5"),
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                title: item.unread ? "Mark read" : "Mark unread",
                                "aria-label": item.unread ? "Mark read" : "Mark unread",
                                onClick: () =>
                                  void store.updateInboxItems([item.id], {
                                    unread: !item.unread,
                                  }),
                                className:
                                  "cursor-pointer rounded-sm p-1 text-soft outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                              },
                              item.unread
                                ? ICONS.mailOpen(h, "size-3.5")
                                : ICONS.mail(h, "size-3.5"),
                            ),
                          ),
                        ),
                      );
                    }),
                  ),
            ),
          ),
        // Gmail-style Thread View
        showDetailPane &&
          h(
            "section",
            {
              "aria-label": "Message thread",
              className: "flex min-h-0 min-w-0 flex-1 flex-col bg-transparent",
            },
            !selected
              ? activeThreadId && activeDetailLoading
                ? h(
                    "div",
                    {
                      "data-testid": "inbox-detail-loading",
                      className:
                        "flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center",
                    },
                    ICONS.loaderCircle(h, "size-5 animate-spin text-quiet"),
                    h("p", { className: "text-sm text-soft" }, "Loading message…"),
                  )
                : activeThreadId && activeDetailError
                  ? h(
                      "div",
                      {
                        "data-testid": "inbox-detail-missing",
                        className:
                          "flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center",
                      },
                      ICONS.mailOpen(h, "size-6 text-quiet"),
                      h(
                        "div",
                        { className: "flex flex-col gap-1" },
                        h(
                          "p",
                          { className: "text-sm font-medium text-foreground" },
                          "Message not found",
                        ),
                        h("p", { className: "max-w-md text-xs text-soft" }, activeDetailError),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "outline",
                          size: "xs",
                          onClick: closeThread,
                          className: "h-7 gap-1 px-2.5 text-xs",
                        },
                        ICONS.arrowLeft(h, "size-3.5"),
                        h("span", null, "Back to Inbox"),
                      ),
                    )
                  : h(
                      "div",
                      {
                        className:
                          "flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center",
                      },
                      ICONS.mailOpen(h, "size-6 text-quiet"),
                      h(
                        "p",
                        { className: "text-sm text-soft" },
                        "Select a message from Thermy to read or reply.",
                      ),
                    )
              : h(
                  Fragment,
                  null,
                  // Thread Action Toolbar
                  h(
                    "div",
                    {
                      className:
                        "flex flex-none flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b bg-surface-header/60 px-3 py-1.5 sm:px-4",
                    },
                    h(
                      "div",
                      { className: "flex items-center gap-1" },
                      effectiveLayout === "list" &&
                        h(
                          P.Button,
                          {
                            type: "button",
                            variant: "ghost",
                            size: "xs",
                            onClick: closeThread,
                            className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                          },
                          ICONS.arrowLeft(h, "size-3.5"),
                          h("span", null, "Inbox"),
                        ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          onClick: () => {
                            void store.updateInboxItems([selected.id], {
                              archived: !selected.archived,
                            });
                            if (effectiveLayout === "list") closeThread();
                          },
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        ICONS.archive(h, "size-3.5"),
                        h("span", null, selected.archived ? "Move to Inbox" : "Done"),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          onClick: () =>
                            void store.updateInboxItems([selected.id], {
                              unread: !selected.unread,
                            }),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        selected.unread ? ICONS.mailOpen(h, "size-3.5") : ICONS.mail(h, "size-3.5"),
                        h("span", null, selected.unread ? "Mark read" : "Mark unread"),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "icon-xs",
                          "aria-label": selected.starred ? "Unstar thread" : "Star thread",
                          onClick: () =>
                            void store.updateInboxItems([selected.id], {
                              starred: !selected.starred,
                            }),
                          className: selected.starred
                            ? "text-needs"
                            : "text-soft hover:text-foreground",
                        },
                        ICONS.star(h, "size-3.5", Boolean(selected.starred)),
                      ),
                    ),
                    h(
                      "div",
                      { className: "flex items-center gap-1" },
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          "data-testid": "inbox-copy-link-btn",
                          "aria-label": "Copy link to message",
                          title:
                            copiedKind === "link"
                              ? "Copied link"
                              : `Copy link (${buildInboxItemHash(selected.id)})`,
                          onClick: () => triggerCopy("link", buildInboxItemUrl(selected.id)),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        copiedKind === "link"
                          ? ICONS.check(h, "size-3.5 text-good")
                          : ICONS.link(h, "size-3.5"),
                        h("span", null, copiedKind === "link" ? "Copied" : "Copy link"),
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          variant: "ghost",
                          size: "xs",
                          "data-testid": "inbox-copy-id-btn",
                          "aria-label": "Copy message ID",
                          title: copiedKind === "id" ? "Copied ID" : `Copy ID (${selected.id})`,
                          onClick: () => triggerCopy("id", selected.id),
                          className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                        },
                        copiedKind === "id"
                          ? ICONS.check(h, "size-3.5 text-good")
                          : ICONS.copy(h, "size-3.5"),
                        h("span", null, copiedKind === "id" ? "Copied" : "Copy ID"),
                      ),
                      selected.runId &&
                        h(
                          P.Button,
                          {
                            type: "button",
                            variant: "ghost",
                            size: "xs",
                            asChild: true,
                            className: "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                          },
                          h(
                            "a",
                            { href: `#/runs/${encodeURIComponent(selected.runId)}` },
                            h("span", null, "Open run"),
                            ICONS.externalLink(h, "size-3"),
                          ),
                        ),
                      selectedIdx >= 0 &&
                        isSm &&
                        h(
                          "div",
                          { className: "flex items-center gap-0.5", style: { paddingLeft: 4 } },
                          h(
                            "span",
                            { className: "mr-1 font-mono text-[11px] text-quiet tabular-nums" },
                            `${selectedIdx + 1}/${filtered.length}`,
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "ghost",
                              size: "icon-xs",
                              disabled: selectedIdx <= 0,
                              "aria-label": "Previous message",
                              onClick: () => {
                                const prev = filtered[selectedIdx - 1];
                                if (prev) openThread(prev);
                              },
                            },
                            ICONS.chevronLeft(h, "size-3.5"),
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "ghost",
                              size: "icon-xs",
                              disabled: selectedIdx >= filtered.length - 1,
                              "aria-label": "Next message",
                              onClick: () => {
                                const next = filtered[selectedIdx + 1];
                                if (next) openThread(next);
                              },
                            },
                            ICONS.chevronRight(h, "size-3.5"),
                          ),
                        ),
                    ),
                  ),
                  // Scrollable Thread Body
                  h(
                    "div",
                    { className: "min-h-0 flex-1 overflow-y-auto" },
                    h(
                      "div",
                      {
                        className: "mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6",
                      },
                      h(
                        "div",
                        { className: "flex flex-wrap items-center gap-2" },
                        h(
                          "h2",
                          { className: "text-lg font-semibold tracking-tight text-foreground" },
                          displaySubject(selected),
                        ),
                        h(
                          P.Badge,
                          { variant: "outline", className: "text-[11px] text-soft" },
                          selected.kindLabel,
                        ),
                        selected.runId &&
                          h(
                            "a",
                            {
                              href: `#/runs/${encodeURIComponent(selected.runId)}`,
                              className:
                                "rounded-md border border-border bg-surface-header/60 px-2 py-0.5 font-mono text-[11px] text-soft hover:text-foreground",
                            },
                            selected.campaignName,
                          ),
                      ),
                      // Single Primary Message Card (<article>) — 5-State STE Briefing UI (zero colored left stripes)
                      h(
                        "article",
                        {
                          "data-testid": "inbox-briefing-article",
                          className:
                            "flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5",
                        },
                        h(
                          "div",
                          { className: "flex flex-wrap items-start justify-between gap-2.5" },
                          h(
                            "div",
                            { className: "flex min-w-0 items-center gap-2.5" },
                            h(ThermyAvatar, {
                              px: 32,
                              still: briefState !== "investigating",
                              busy: briefState === "investigating",
                            }),
                            h(
                              "div",
                              { className: "flex min-w-0 flex-col" },
                              h(
                                "div",
                                { className: "flex flex-wrap items-baseline gap-1.5" },
                                h(
                                  "span",
                                  { className: "text-[13px] font-semibold text-foreground" },
                                  "Thermy",
                                ),
                                h(
                                  "span",
                                  { className: "truncate font-mono text-[11px] text-quiet" },
                                  "<thermy@thermite.local>",
                                ),
                              ),
                              h(
                                "span",
                                { className: "text-xs text-quiet" },
                                `to you · ${formatRelativeTime(selected.createdAt)}`,
                              ),
                            ),
                          ),
                          h(
                            "div",
                            { className: "flex shrink-0 flex-wrap items-center gap-2" },
                            briefState === "ready" &&
                              h(
                                Fragment,
                                null,
                                h(
                                  M.Status,
                                  { tone: "good", className: "text-xs" },
                                  "Briefing ready",
                                ),
                                h(
                                  P.Button,
                                  {
                                    type: "button",
                                    variant: "ghost",
                                    size: "xs",
                                    "data-testid": "inbox-reexplain-btn",
                                    disabled: isRefreshingSelected,
                                    onClick: () =>
                                      void store.triggerInboxBriefingRefresh(selected.id, {
                                        force: true,
                                      }),
                                    className:
                                      "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                                  },
                                  ICONS.refreshCw(
                                    h,
                                    `size-3 ${isRefreshingSelected ? "animate-spin" : ""}`,
                                  ),
                                  h("span", null, "Re-explain"),
                                ),
                              ),
                            briefState === "investigating" &&
                              h(
                                M.Status,
                                { tone: "working", className: "text-xs" },
                                rawBriefStatus === "queued" ? "Queued" : "Investigating",
                              ),
                            briefState === "disabled" &&
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  variant: "ghost",
                                  size: "xs",
                                  "data-testid": "inbox-explain-btn",
                                  disabled: isRefreshingSelected,
                                  onClick: () =>
                                    void store.triggerInboxBriefingRefresh(selected.id, {
                                      force: true,
                                    }),
                                  className:
                                    "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                                },
                                ICONS.refreshCw(
                                  h,
                                  `size-3 ${isRefreshingSelected ? "animate-spin" : ""}`,
                                ),
                                h("span", null, "Explain"),
                              ),
                            briefState === "no_model" &&
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  variant: "ghost",
                                  size: "xs",
                                  disabled: true,
                                  "data-testid": "inbox-explain-disabled-btn",
                                  title:
                                    "Connect a model provider in Setup › Providers to generate plain-English briefings.",
                                  className: "h-7 gap-1 px-2 text-xs text-quiet",
                                },
                                ICONS.refreshCw(h, "size-3"),
                                h("span", null, "Explain"),
                              ),
                          ),
                        ),
                        // State 1: Ready (STE Briefing + Collapsed Investigation Steps + Collapsed Original Alert)
                        briefState === "ready" &&
                          h(
                            "div",
                            { className: "flex flex-col gap-3" },
                            h(
                              "div",
                              {
                                "data-testid": "inbox-ste-briefing-body",
                                className:
                                  "flex flex-col gap-1.5 text-[13.5px] leading-relaxed text-foreground",
                              },
                              h(MarkdownText, {
                                text: selected.briefing.bodyMarkdown,
                                chatMod,
                                navigate,
                              }),
                            ),
                            readyInvestigationSteps.length > 0 &&
                              h(InvestigationStepsFold, {
                                key: `inv-${selected.id}`,
                                steps: readyInvestigationSteps,
                                durationMs: selected.briefing.durationMs,
                                chatMod,
                              }),
                            h(OriginalTechnicalAlertBlock, {
                              item: selected,
                              defaultExpanded: false,
                              chatMod,
                              navigate,
                            }),
                          ),
                        // State 2: Investigating / Queued (Uniform-Hairline Info Callout + Streaming TraceSteps + Expanded Raw Alert)
                        briefState === "investigating" &&
                          h(
                            "div",
                            { className: "flex flex-col gap-3" },
                            h(
                              M.Callout,
                              {
                                tone: "info",
                                "data-testid": "inbox-investigating-callout",
                                eyebrow: rawBriefStatus === "queued" ? "QUEUED" : "INVESTIGATING",
                                title:
                                  rawBriefStatus === "queued"
                                    ? `Queued to inspect ${selected.campaignName} and write a plain-English briefing…`
                                    : `Inspecting ${selected.campaignName} diff, checks, and run state…`,
                                action: h(
                                  P.Button,
                                  {
                                    type: "button",
                                    variant: "ghost",
                                    size: "xs",
                                    "data-testid": "inbox-stop-briefing-btn",
                                    onClick: () => void store.stopInboxBriefing(selected.id),
                                    className:
                                      "h-7 gap-1 px-2 text-xs text-soft hover:text-foreground",
                                  },
                                  ICONS.square(h, "size-3"),
                                  h("span", null, "Stop"),
                                ),
                              },
                              h(
                                "div",
                                { className: "mt-1.5 flex flex-col gap-2" },
                                h(
                                  "span",
                                  {
                                    className: "inline-flex items-center gap-1.5 text-xs text-soft",
                                  },
                                  ICONS.loaderCircle(
                                    h,
                                    "size-3.5 shrink-0 animate-spin text-working",
                                  ),
                                  h(
                                    "span",
                                    null,
                                    "Read-only tools only · you can decide below right now without waiting.",
                                  ),
                                ),
                                liveBriefingSteps.length > 0 &&
                                  chatMod?.TraceSteps &&
                                  h(chatMod.TraceSteps, {
                                    steps: liveBriefingSteps,
                                    working: true,
                                    toolLabels: THERMY_TOOL_LABELS,
                                  }),
                              ),
                            ),
                            h(OriginalTechnicalAlertBlock, {
                              item: selected,
                              defaultExpanded: true,
                              chatMod,
                              navigate,
                            }),
                          ),
                        // State 3: Failed (Uniform-Hairline Needs Callout + Retry Briefing + Expanded Raw Alert)
                        briefState === "failed" &&
                          h(
                            "div",
                            { className: "flex flex-col gap-3" },
                            h(
                              M.Callout,
                              {
                                tone: "needs",
                                "data-testid": "inbox-failed-callout",
                                title: "Plain-English briefing could not finish",
                                action: h(
                                  P.Button,
                                  {
                                    type: "button",
                                    variant: "outline",
                                    size: "xs",
                                    "data-testid": "inbox-retry-briefing-btn",
                                    disabled: isRefreshingSelected,
                                    onClick: () =>
                                      void store.triggerInboxBriefingRefresh(selected.id, {
                                        force: true,
                                      }),
                                    className: "h-7 gap-1 px-2.5 text-xs",
                                  },
                                  ICONS.refreshCw(
                                    h,
                                    `size-3 ${isRefreshingSelected ? "animate-spin" : ""}`,
                                  ),
                                  h("span", null, "Retry briefing"),
                                ),
                              },
                              selected.briefing?.error ||
                                "The background briefing failed. The original alert is shown below.",
                            ),
                            h(OriginalTechnicalAlertBlock, {
                              item: selected,
                              defaultExpanded: true,
                              chatMod,
                              navigate,
                            }),
                          ),
                        // State 4: Disabled / None (Zero Nag Banner + Raw Alert Directly)
                        briefState === "disabled" &&
                          h(
                            "div",
                            {
                              "data-testid": "inbox-disabled-body",
                              className: "flex flex-col gap-3",
                            },
                            h(RawAlertContent, {
                              item: selected,
                              chatMod,
                              navigate,
                              compact: false,
                            }),
                          ),
                        // State 5: No Model Configured (Quiet Neutral 1-Line Callout + Raw Alert)
                        briefState === "no_model" &&
                          h(
                            "div",
                            { className: "flex flex-col gap-3" },
                            h(
                              M.Callout,
                              {
                                tone: "neutral",
                                "data-testid": "inbox-no-model-callout",
                                action: h(
                                  M.TextLink,
                                  {
                                    href: "#/setup/providers",
                                    onClick: (e) => {
                                      if (navigate) {
                                        e.preventDefault();
                                        navigate("#/setup/providers");
                                      }
                                    },
                                    className: "text-xs font-medium whitespace-nowrap",
                                  },
                                  "Connect provider",
                                ),
                              },
                              h(
                                "span",
                                { className: "text-xs text-soft" },
                                "Automatic plain-English briefings require a connected model provider.",
                              ),
                            ),
                            h(
                              "div",
                              { className: "flex flex-col gap-3" },
                              h(RawAlertContent, {
                                item: selected,
                                chatMod,
                                navigate,
                                compact: false,
                              }),
                            ),
                          ),
                        // 1-click needs.resolve action bar (always enabled while open)
                        selected.status === "open"
                          ? h(
                              "div",
                              {
                                "data-testid": "inbox-actions-bar",
                                className: "flex flex-wrap items-center gap-2 border-t pt-3",
                              },
                              ...normalizeInboxActions(selected.actions).map((act) =>
                                h(
                                  P.Button,
                                  {
                                    key: act.resolution,
                                    type: "button",
                                    size: "sm",
                                    variant: act.primary ? "default" : "outline",
                                    title: inboxActionTitle(selected.kindLabel, act.resolution),
                                    disabled: resolvingKey === `${selected.id}:${act.resolution}`,
                                    onClick: async () => {
                                      setResolvingKey(`${selected.id}:${act.resolution}`);
                                      try {
                                        await store.resolveInboxNeed(selected, act.resolution);
                                      } finally {
                                        setResolvingKey("");
                                      }
                                    },
                                  },
                                  act.label,
                                ),
                              ),
                            )
                          : h(
                              "div",
                              {
                                className:
                                  "flex items-center gap-2 border-t pt-3 text-xs text-soft",
                              },
                              h(M.Dot, { tone: "good", className: "size-1.5" }),
                              h(
                                "span",
                                null,
                                "Resolved · ",
                                h(
                                  "strong",
                                  { className: "font-medium text-foreground" },
                                  selected.resolvedLabel || "Done",
                                ),
                              ),
                            ),
                      ),
                      // Stacked Thread Replies (Turn 1 autonomous briefing filtered out!)
                      followUpTurns.length > 0
                        ? h(
                            "div",
                            {
                              "data-testid": "inbox-thread-replies",
                              className:
                                "flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5",
                            },
                            h(
                              "div",
                              {
                                className:
                                  "flex items-center justify-between gap-2 border-b pb-2.5",
                              },
                              h(
                                "span",
                                { className: "text-xs font-semibold text-foreground" },
                                `Thread replies (${followUpTurns.length})`,
                              ),
                              (linkedSession?.id || activeSessionId) &&
                                h(
                                  P.Button,
                                  {
                                    type: "button",
                                    variant: "ghost",
                                    size: "xs",
                                    onClick: () =>
                                      openLinkedInThermy(linkedSession?.id || activeSessionId),
                                    className: "text-xs text-soft hover:text-foreground",
                                  },
                                  "Open in Thermy",
                                ),
                            ),
                            h(TurnsStream, {
                              turns: followUpTurns,
                              chatMod,
                              navigate,
                            }),
                          )
                        : h(
                            "p",
                            { className: "px-1 text-xs text-quiet" },
                            briefState === "ready"
                              ? "Ask a follow-up below — Thermy already inspected this attempt's diff and logs."
                              : "Reply below to continue this thread with Thermy, or use the quick actions above.",
                          ),
                    ),
                  ),
                  openAsks.length > 0 &&
                    h(
                      "div",
                      { className: "mx-auto grid w-full max-w-3xl gap-2 px-4 pb-2.5 sm:px-6" },
                      ...openAsks.map((ask) =>
                        h(PermissionCallCard, {
                          key: ask.id,
                          ask,
                          onResolve: (ans, note) => store.resolveAsk(ask.id, ans, note),
                        }),
                      ),
                    ),
                  h(
                    "div",
                    { className: "mx-auto w-full max-w-3xl flex-none px-4 pb-4 sm:px-6" },
                    state.sendingError &&
                      h("div", { className: "mb-2" }, h(M.Wrong, { said: state.sendingError })),
                    h(FxbotComposer, {
                      state,
                      composerKind: "inbox",
                      streaming: isInboxStreaming,
                      showAttach: true,
                      onStop: () => selected?.sessionId && void store.stopTurn(selected.sessionId),
                      placeholder: `Reply to Thermy about ${selected.campaignName}…`,
                      onSend: (text, files) => void store.replyInbox(selected.id, text, files),
                    }),
                  ),
                ),
          ),
      ),
      h(ThermyPageViewerHost, { navigate }),
    );
  };
}

// =============================================================================
// Surface 3: Thermy Workbench (`nav.item`, `#/plugins/thermy`)
// =============================================================================

function makeWorkbenchScreen(rt, store, ui) {
  const { createElement: h, Fragment, useState, useEffect, useRef } = rt.React;
  const memo = typeof rt.React?.memo === "function" ? rt.React.memo : (c) => c;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const {
    useThermyState,
    useThermySelector,
    useViewportWidth,
    ThermyChatPane,
    ThermyPageViewerHost,
  } = ui;

  const ThermyRightPanel = memo(function ThermyRightPanel({
    navigate,
    onSelectSession,
    onNew,
    onClose,
    closeButtonRef,
  }) {
    const state = useThermySelector((s) => ({
      providers: s.providers,
      config: s.config,
      status: s.status,
      permissions: s.permissions,
      botPlugins: s.botPlugins,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
      library: s.library,
      memories: s.memories,
    }));
    const [tab, setTab] = useState("details");
    const [memQuery, setMemQuery] = useState("");
    const [memDraft, setMemDraft] = useState("");
    const [previewItem, setPreviewItem] = useState(null);

    // Load library and memories strictly when the Workbench right panel is actually open.
    useEffect(() => {
      void store.refreshLibrary();
      void store.refreshMemories();
    }, []);

    useEffect(() => {
      if (tab === "library") void store.refreshLibrary();
      if (tab === "memories") void store.refreshMemories();
    }, [tab]);

    const providerName =
      (state.providers ?? []).find(
        (p) => p.id === (state.config?.providerId || state.status?.providerId),
      )?.name ||
      state.config?.providerId ||
      state.status?.providerId ||
      "Synced from Providers";
    const modeLabel =
      PERMISSION_MODES.find((m) => m.value === state.permissions?.mode)?.label ?? "Ask";
    const activePlugins = (state.botPlugins ?? []).filter((p) => p.installed && p.enabled);

    const filteredMemories = (state.memories ?? []).filter((m) =>
      String(m.text ?? "")
        .toLowerCase()
        .includes(memQuery.trim().toLowerCase()),
    );
    const recentLib = (state.library ?? []).filter((i) => isRecentIso(i.updatedAt));
    const olderLib = (state.library ?? []).filter((i) => !isRecentIso(i.updatedAt));

    return h(
      "div",
      { className: "flex min-h-0 flex-1 flex-col bg-transparent" },
      h(
        "div",
        { className: "flex flex-none items-center justify-between gap-2 border-b px-3" },
        h(M.Tabs, {
          label: "Thermy panel",
          bare: true,
          chosen: tab,
          onChoose: (id) => setTab(id),
          tabs: [
            { id: "details", label: "Details" },
            { id: "library", label: "Library", count: (state.library ?? []).length },
            { id: "memories", label: "Memories", count: (state.memories ?? []).length },
          ],
        }),
        onClose &&
          h(
            P.Button,
            {
              ref: closeButtonRef,
              type: "button",
              variant: "ghost",
              size: "icon-xs",
              "aria-label": "Close panel",
              onClick: onClose,
            },
            ICONS.x(h, "size-3.5"),
          ),
      ),
      h(
        "div",
        { className: "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 text-sm" },
        tab === "details" &&
          h(
            Fragment,
            null,
            h(
              "dl",
              { className: "grid gap-3 text-xs" },
              h(
                "div",
                { className: "grid gap-0.5" },
                h("dt", { className: "text-quiet" }, "Provider"),
                h("dd", { className: "text-foreground" }, providerName),
              ),
              h(
                "div",
                { className: "grid gap-0.5" },
                h("dt", { className: "text-quiet" }, "Model"),
                h(
                  "dd",
                  { className: "font-mono text-foreground" },
                  state.status?.model || state.config?.model || "None",
                ),
              ),
              h(
                "div",
                { className: "grid gap-0.5" },
                h("dt", { className: "text-quiet" }, "Permissions"),
                h("dd", { className: "text-foreground" }, modeLabel),
              ),
              h(
                "div",
                { className: "grid gap-1" },
                h(
                  "div",
                  { className: "flex items-center justify-between" },
                  h("dt", { className: "text-quiet" }, `Bot plugins (${activePlugins.length})`),
                  h(
                    M.TextLink,
                    {
                      href: "#/setup/thermy",
                      onClick: (e) => {
                        if (navigate) {
                          e.preventDefault();
                          navigate("#/setup/thermy");
                        }
                      },
                      className: "text-xs",
                    },
                    "Manage",
                  ),
                ),
                h(
                  "dd",
                  { className: "text-xs leading-relaxed text-foreground" },
                  activePlugins.length > 0 ? activePlugins.map((p) => p.name).join(", ") : "None",
                ),
              ),
            ),
            h(
              "section",
              { "aria-label": "Sessions", className: "flex flex-col gap-2" },
              h(
                "div",
                { className: "flex items-center justify-between gap-2" },
                h("h3", { className: "text-xs font-semibold text-foreground" }, "Sessions"),
                h(
                  P.Button,
                  {
                    type: "button",
                    variant: "ghost",
                    size: "xs",
                    onClick: onNew,
                    className: "gap-1 text-xs text-soft hover:text-foreground",
                  },
                  ICONS.plus(h, "size-3"),
                  h("span", null, "New"),
                ),
              ),
              state.sessions.length === 0
                ? h("p", { className: "text-xs text-soft" }, "No threads yet.")
                : h(
                    M.HairlineList,
                    null,
                    ...state.sessions.map((s) =>
                      h(
                        M.HairlineRow,
                        {
                          key: s.id,
                          selected: s.id === state.activeSessionId,
                          onClick: () => onSelectSession(s.id),
                          className: "flex-col items-start gap-0.5 px-2.5 py-2",
                        },
                        h(
                          "span",
                          { className: "w-full truncate text-[13px] font-medium text-foreground" },
                          s.title,
                        ),
                        h(
                          "span",
                          {
                            className: "flex items-center gap-1.5 font-mono text-[11px] text-quiet",
                          },
                          h("span", null, formatRelativeTime(s.updatedAt)),
                          s.inboxItemId &&
                            h(
                              Fragment,
                              null,
                              h("span", { "aria-hidden": "true" }, "·"),
                              h("span", null, "Inbox"),
                            ),
                          s.scopeKind === "campaign" &&
                            h(
                              Fragment,
                              null,
                              h("span", { "aria-hidden": "true" }, "·"),
                              h(
                                "span",
                                { className: "truncate" },
                                `Campaign${s.campaignName ? ` · ${s.campaignName}` : ""}`,
                              ),
                            ),
                          s.scopeKind === "page" &&
                            h(
                              Fragment,
                              null,
                              h("span", { "aria-hidden": "true" }, "·"),
                              h("span", { className: "truncate" }, "Page"),
                            ),
                        ),
                      ),
                    ),
                  ),
            ),
          ),
        tab === "library" &&
          h(
            "div",
            { className: "flex flex-col gap-5" },
            (state.library ?? []).length === 0
              ? h(
                  "p",
                  { className: "text-xs text-soft" },
                  "No files in Library yet. Use the paperclip in the composer to upload.",
                )
              : h(
                  Fragment,
                  null,
                  recentLib.length > 0 &&
                    h(
                      "section",
                      { "aria-label": "This week", className: "flex flex-col gap-2" },
                      h("h3", { className: "text-xs font-semibold text-foreground" }, "This week"),
                      h(
                        M.HairlineList,
                        null,
                        ...recentLib.map((item) =>
                          h(
                            M.HairlineRow,
                            {
                              key: item.id,
                              onClick: () => {
                                if (isLikelyPageLibraryItem(item)) {
                                  void store.openPage(item.id);
                                } else {
                                  setPreviewItem(item);
                                }
                              },
                              className: "gap-2.5 px-2.5 py-2",
                            },
                            ICONS.fileText(h, "size-3.5 shrink-0 text-quiet"),
                            h(
                              "span",
                              {
                                className:
                                  "min-w-0 flex-1 truncate font-mono text-xs text-foreground",
                              },
                              item.name,
                            ),
                            h(
                              "span",
                              { className: "shrink-0 font-mono text-[11px] text-quiet" },
                              formatBytes(item.sizeBytes),
                            ),
                          ),
                        ),
                      ),
                    ),
                  olderLib.length > 0 &&
                    h(
                      "section",
                      { "aria-label": "Older", className: "flex flex-col gap-2" },
                      h("h3", { className: "text-xs font-semibold text-foreground" }, "Older"),
                      h(
                        M.HairlineList,
                        null,
                        ...olderLib.map((item) =>
                          h(
                            M.HairlineRow,
                            {
                              key: item.id,
                              onClick: () => {
                                if (isLikelyPageLibraryItem(item)) {
                                  void store.openPage(item.id);
                                } else {
                                  setPreviewItem(item);
                                }
                              },
                              className: "gap-2.5 px-2.5 py-2",
                            },
                            ICONS.fileText(h, "size-3.5 shrink-0 text-quiet"),
                            h(
                              "span",
                              {
                                className:
                                  "min-w-0 flex-1 truncate font-mono text-xs text-foreground",
                              },
                              item.name,
                            ),
                            h(
                              "span",
                              { className: "shrink-0 font-mono text-[11px] text-quiet" },
                              formatBytes(item.sizeBytes),
                            ),
                          ),
                        ),
                      ),
                    ),
                ),
          ),
        tab === "memories" &&
          h(
            "div",
            { className: "flex flex-col gap-3" },
            h(
              "form",
              {
                className: "flex flex-col gap-2",
                onSubmit: async (e) => {
                  e.preventDefault();
                  if (await store.addMemory(memDraft)) setMemDraft("");
                },
              },
              h(M.TextInput, {
                "aria-label": "Add a memory for Thermy",
                placeholder: "Something Thermy should remember…",
                value: memDraft,
                onChange: (e) => setMemDraft(e.target.value),
                className: "h-8 text-base sm:text-xs",
              }),
              memDraft.trim() &&
                h(P.Button, { type: "submit", size: "xs", className: "self-start" }, "Add memory"),
            ),
            h(
              "div",
              { className: "relative" },
              h(
                "span",
                {
                  className:
                    "pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-quiet",
                  "aria-hidden": "true",
                },
                ICONS.search(h, "size-3.5"),
              ),
              h(M.TextInput, {
                "aria-label": "Search memories",
                placeholder: "Search memories",
                value: memQuery,
                onChange: (e) => setMemQuery(e.target.value),
                className: "h-8 pl-8 text-base sm:text-xs",
              }),
            ),
            filteredMemories.length === 0
              ? h("p", { className: "text-xs text-soft" }, "No memories match.")
              : h(
                  M.HairlineList,
                  null,
                  ...filteredMemories.map((mem) =>
                    h(
                      "div",
                      { key: mem.id, className: "flex flex-col gap-1.5 px-2.5 py-2.5 text-xs" },
                      h("p", { className: "leading-relaxed text-foreground" }, mem.text),
                      h(
                        "div",
                        {
                          className:
                            "flex items-center justify-between gap-2 text-[11px] text-quiet",
                        },
                        h(
                          "span",
                          null,
                          `${formatRelativeTime(mem.updatedAt)} · ${mem.by || "Thermy"}`,
                        ),
                        h(
                          P.Button,
                          {
                            type: "button",
                            variant: "ghost",
                            size: "xs",
                            onClick: () => void store.deleteMemory(mem.id),
                            className: "h-auto px-1 text-[11px] text-soft hover:text-foreground",
                          },
                          "Forget",
                        ),
                      ),
                    ),
                  ),
                ),
          ),
      ),
      h(
        M.ResponsiveDialog,
        {
          open: Boolean(previewItem),
          onOpenChange: (open) => {
            if (!open) setPreviewItem(null);
          },
          title: previewItem?.name ?? "",
          description: previewItem
            ? `${formatBytes(previewItem.sizeBytes)} · Saved ${formatRelativeTime(previewItem.updatedAt)}`
            : undefined,
        },
        previewItem &&
          h(
            "div",
            { className: "flex flex-col gap-3" },
            previewItem.type?.startsWith("image/") &&
              h("img", {
                src: `/v1/plugins/thermy/library/${encodeURIComponent(previewItem.id)}`,
                alt: previewItem.name,
                className: "max-h-80 w-full rounded-md border border-border object-contain",
              }),
            previewItem.previewText &&
              h(
                "pre",
                {
                  className:
                    "m-0 overflow-auto rounded-md border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground",
                  style: { maxHeight: "20rem" },
                },
                previewItem.previewText,
              ),
            h(
              "div",
              { className: "flex items-center justify-between gap-2" },
              h(
                M.TextLink,
                {
                  href: `/v1/plugins/thermy/library/${encodeURIComponent(previewItem.id)}`,
                  className: "text-xs",
                },
                "Download file",
              ),
              h(
                P.Button,
                {
                  type: "button",
                  variant: "ghost",
                  size: "xs",
                  onClick: async () => {
                    const id = previewItem.id;
                    setPreviewItem(null);
                    await store.deleteLibraryItem(id);
                  },
                  className: "text-xs text-wrong",
                },
                "Delete",
              ),
            ),
          ),
      ),
    );
  });

  return function ThermyWorkbenchScreen({ navigate }) {
    const state = useThermyState();
    const vw = useViewportWidth();
    const isMd = vw >= 768;
    const [panelOpen, setPanelOpen] = useState(false);
    const [linkedDrafts, setLinkedDrafts] = useState([]);
    const closeBtnRef = useRef(null);
    const toggleBtnRef = useRef(null);

    useEffect(() => {
      void store.ensureSurface("workbench");
    }, []);

    const activeSession =
      (state.sessions ?? []).find((s) => s && s.id === state.activeSessionId) ??
      (state.activeSessionId ? state.sessionDetails?.[state.activeSessionId] : null) ??
      null;
    const activeScopeId = typeof activeSession?.scopeId === "string" ? activeSession.scopeId : "";
    const isCampaignSetupThread = activeScopeId.startsWith("campaign_setup:");

    useEffect(() => {
      if (!isCampaignSetupThread || typeof rt?.client?.call !== "function") return undefined;
      let cancelled = false;
      void rt.client
        .call("campaigns.drafts_list", {})
        .then((res) => {
          if (!cancelled && Array.isArray(res?.drafts)) {
            setLinkedDrafts(res.drafts);
          }
        })
        .catch(() => {
          // Drafts endpoint unavailable or caller lacks runs:read; hide contextual resume CTA.
        });
      return () => {
        cancelled = true;
      };
    }, [isCampaignSetupThread, state.activeSessionId, activeScopeId]);

    const matchedCampaignDraft = isCampaignSetupThread
      ? findMatchingCampaignDraftForSession(linkedDrafts, activeSession)
      : null;

    useEffect(() => {
      if (!panelOpen || isMd || typeof window === "undefined") return undefined;
      closeBtnRef.current?.focus();
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setPanelOpen(false);
          toggleBtnRef.current?.focus();
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [panelOpen, isMd]);

    const closePanel = () => {
      setPanelOpen(false);
      if (!isMd) toggleBtnRef.current?.focus();
    };

    return h(
      M.Workbench,
      null,
      h(M.WorkbenchBar, {
        title: "Thermy",
        meta: state.status?.model || state.config?.model || undefined,
        actions: h(
          Fragment,
          null,
          matchedCampaignDraft &&
            h(
              M.Act,
              {
                look: "main",
                href: `#/campaigns/new?draft=${encodeURIComponent(matchedCampaignDraft.draftId)}`,
                "data-testid": "thermy-workbench-resume-draft",
                onClick: (e) => {
                  if (navigate) {
                    e.preventDefault();
                    navigate(
                      `#/campaigns/new?draft=${encodeURIComponent(matchedCampaignDraft.draftId)}`,
                    );
                  }
                },
                className: "h-8 gap-1.5 px-2.5 text-xs",
              },
              "Resume in Campaign Studio",
            ),
          h(
            M.Act,
            {
              href: "#/campaigns/new?path=guided",
              "data-testid": "thermy-workbench-build-campaign",
              onClick: (e) => {
                if (navigate) {
                  e.preventDefault();
                  navigate("#/campaigns/new?path=guided");
                }
              },
              className: "h-8 gap-1.5 px-2.5 text-xs",
            },
            ICONS.plus(h, "size-3.5"),
            "Build campaign",
          ),
          h(
            P.Button,
            {
              ref: toggleBtnRef,
              type: "button",
              variant: "ghost",
              size: "icon",
              "aria-label": "Details, library and memories",
              title: "Details, library and memories",
              "aria-expanded": panelOpen,
              onClick: () => setPanelOpen((v) => !v),
              className: "size-8 rounded-md text-soft hover:text-foreground",
            },
            ICONS.panelRight(h, "size-4"),
          ),
          h(
            M.Act,
            { href: "#/setup/thermy", className: "h-8 gap-1.5 px-2.5 text-xs" },
            ICONS.sliders(h, "size-3.5"),
            "Settings",
          ),
        ),
      }),
      h(
        "div",
        { className: "relative flex min-h-0 flex-1 overflow-hidden" },
        h(
          "div",
          { "data-chat": "", className: "flex min-h-0 min-w-0 flex-1 flex-col" },
          h(
            "div",
            {
              "data-mg-surface": "pane",
              className: "flex min-h-0 min-w-0 flex-1 flex-col bg-background",
            },
            h(ThermyChatPane, { state, navigate, showAttach: true }),
          ),
        ),
        panelOpen &&
          !isMd &&
          h("div", {
            role: "presentation",
            "aria-hidden": "true",
            "data-testid": "thermy-right-panel-backdrop",
            onClick: closePanel,
            className: "absolute inset-0 z-20",
            style: {
              backgroundColor: "color-mix(in srgb, var(--foreground) 20%, transparent)",
            },
          }),
        panelOpen &&
          h(
            "aside",
            {
              "aria-label": "Thermy details, library and memories",
              "data-mg-surface": "sidebar",
              ...(isMd ? {} : { role: "dialog", "aria-modal": true }),
              className: `${isMd ? "flex" : "absolute flex"} flex-col border-l bg-background`,
              style: {
                width: 312,
                maxWidth: "90vw",
                ...(isMd
                  ? {}
                  : {
                      top: 0,
                      bottom: 0,
                      right: 0,
                      zIndex: 30,
                      boxShadow: "var(--elev-md)",
                    }),
              },
            },
            h(ThermyRightPanel, {
              navigate,
              closeButtonRef: closeBtnRef,
              onSelectSession: (id) => {
                void store.selectSession(id);
                if (!isMd) closePanel();
              },
              onNew: () => {
                void store.startFreshThread();
                if (!isMd) closePanel();
              },
              onClose: closePanel,
            }),
          ),
      ),
      h(ThermyPageViewerHost, { navigate }),
    );
  };
}

// =============================================================================
// Surface 4: Page-Aware Corner Popover (`shell.corner`, ⌘J)
// =============================================================================

function makeCornerSurface(rt, store, ui) {
  const { createElement: h, Fragment, useState, useEffect } = rt.React;
  const useCallback =
    typeof rt.React?.useCallback === "function" ? rt.React.useCallback : (fn) => fn;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const {
    useThermyState,
    useThermySelector,
    useViewportWidth,
    ThermyNavGlyph,
    ThermyChatPane,
    ThermyPageViewerHost,
  } = ui;

  function ThermyCornerClosed({ slotCtx }) {
    const pendingAsks = useThermySelector(
      (s) => (s.permissions?.asks ?? []).filter((a) => a.state === "open").length,
    );
    const route = slotCtx.routeContext;
    const setOpen = slotCtx.onCornerOpenChange;
    const toggleShortcut = formatModShortcut("J");

    if (route?.kind === "setup" && route.setupSection === "thermy") {
      return h(ThermyPageViewerHost, { navigate: slotCtx.navigate });
    }
    return h(
      Fragment,
      null,
      h(
        "div",
        {
          "data-thermy-overlay": "true",
          className: "fixed z-40",
          style: { right: 16, bottom: 16 },
        },
        h(
          "button",
          {
            type: "button",
            onClick: () => setOpen?.(true),
            "aria-label": `Open Thermy (${toggleShortcut})`,
            "data-mg-surface": "popover",
            className:
              "inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-edge bg-popover px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring",
            style: { boxShadow: "var(--elev-md)" },
          },
          h(ThermyNavGlyph),
          h("span", null, "Thermy"),
          pendingAsks > 0 && h(M.Dot, { tone: "needs", className: "size-1.5" }),
          h(
            "kbd",
            { className: "hidden font-mono text-[11px] font-normal text-quiet sm:inline" },
            toggleShortcut,
          ),
        ),
      ),
      h(ThermyPageViewerHost, { navigate: slotCtx.navigate }),
    );
  }

  function ThermyCornerOpen({ slotCtx }) {
    const state = useThermyState();
    const vw = useViewportWidth();
    const isSm = vw >= 640;
    const route = slotCtx.routeContext;
    const setOpen = slotCtx.onCornerOpenChange;
    const [uiView, setUiView] = useState(() =>
      typeof rt?.getUiView === "function" ? rt.getUiView() : undefined,
    );

    const desiredScope = resolveOverlayScope(route, uiView);

    useEffect(() => {
      void store.ensureSurface("corner");
      if (typeof rt?.getUiView === "function") {
        setUiView(rt.getUiView());
      }
      void store.pushUiContextNow();
      if (typeof rt?.subscribeUiView !== "function") {
        return () => {
          store.cancelUiContextPush();
        };
      }
      const unsub = rt.subscribeUiView(() => {
        setUiView(rt.getUiView?.());
        store.scheduleUiContextPush(250);
      });
      return () => {
        unsub?.();
        store.cancelUiContextPush();
      };
    }, []);

    useEffect(() => {
      store.setCornerCloser(() => setOpen?.(false));
      return () => store.setCornerCloser(null);
    }, [setOpen]);

    useEffect(() => {
      void store.syncOverlayScope(desiredScope);
    }, [desiredScope.scopeKey, desiredScope.label, desiredScope.runId]);

    const handleOverlayNavigate = useCallback(
      (target) => {
        setOpen?.(false);
        slotCtx.navigate?.(target);
      },
      [setOpen, slotCtx.navigate],
    );

    const toggleShortcut = formatModShortcut("J");

    const isOverlayStreaming = Boolean(
      state.streamingSessionId &&
        (state.streamingSessionId === state.overlaySessionId ||
          state.streamingSessionId === "__overlay_pending__"),
    );
    const effectiveScope = state.pendingOverlayScope
      ? {
          scopeKind: state.overlayScopeKind,
          scopeId: state.overlayScopeId,
          runId: state.overlayRunId || undefined,
          label: state.overlayScopeLabel || desiredScope.label,
        }
      : desiredScope;
    const contextShort = effectiveScope.label || route?.label?.split(" · ")[0] || "this page";

    const pendingSwitchBanner = state.pendingOverlayScope
      ? h(
          "div",
          {
            "data-testid": "thermy-overlay-switch-banner",
            className:
              "flex flex-none items-center justify-between gap-2 border-b border-border bg-surface-header/60 px-3 py-1.5 text-xs",
          },
          h(
            "span",
            { className: "truncate text-soft" },
            isOverlayStreaming
              ? `Replying on ${state.overlayScopeLabel || "previous thread"}…`
              : `Viewing ${state.overlayScopeLabel || "previous thread"}`,
          ),
          h(
            P.Button,
            {
              type: "button",
              variant: "outline",
              size: "xs",
              "data-testid": "thermy-overlay-switch-btn",
              onClick: () => void store.applyPendingOverlayScope(),
              className: "h-6 shrink-0 px-2 text-xs",
            },
            `Switch to ${state.pendingOverlayScope.label} thread`,
          ),
        )
      : null;

    return h(
      Fragment,
      null,
      h(
        "section",
        {
          "aria-label": "Thermy assistant",
          "data-testid": "thermy-corner-popover",
          "data-thermy-overlay": "true",
          "data-mg-surface": "popover",
          className:
            "fixed z-40 flex flex-col overflow-hidden rounded-md border border-edge bg-popover",
          style: isSm
            ? {
                right: 16,
                bottom: 16,
                width: 400,
                height: "min(540px, 76dvh)",
                boxShadow: "var(--elev-dialog)",
              }
            : {
                left: 8,
                right: 8,
                bottom: 8,
                height: "min(540px, 76dvh)",
                boxShadow: "var(--elev-dialog)",
              },
        },
        h(
          "header",
          {
            className: "flex flex-none items-center justify-between gap-2 border-b px-3",
            style: { height: 44 },
          },
          h(
            "div",
            { className: "flex min-w-0 items-center gap-2" },
            h(ThermyNavGlyph),
            h("span", { className: "text-[13px] font-semibold text-foreground" }, "Thermy"),
            h("span", { className: "truncate font-mono text-[11px] text-quiet" }, contextShort),
          ),
          h(
            "div",
            { className: "flex shrink-0 items-center gap-0.5" },
            h(
              P.Button,
              {
                type: "button",
                variant: "ghost",
                size: "icon-xs",
                "data-testid": "thermy-corner-fresh-thread",
                title: "Start fresh thread",
                "aria-label": "Start fresh thread",
                disabled: isOverlayStreaming,
                onClick: () =>
                  void store.startFreshThread({
                    target: "overlay",
                    ...(effectiveScope.scopeKind !== "general" && effectiveScope.label
                      ? { title: effectiveScope.label }
                      : {}),
                    scopeKind: effectiveScope.scopeKind,
                    ...(effectiveScope.scopeId ? { scopeId: effectiveScope.scopeId } : {}),
                    ...(effectiveScope.runId ? { runId: effectiveScope.runId } : {}),
                  }),
              },
              ICONS.refreshCw(h, "size-3.5"),
            ),
            h(
              P.Button,
              {
                type: "button",
                variant: "ghost",
                size: "icon-xs",
                title: "Open full screen",
                "aria-label": "Open full screen",
                onClick: () => {
                  if (state.overlaySessionId) {
                    void store.selectSession(state.overlaySessionId);
                  }
                  setOpen?.(false);
                  slotCtx.navigate?.("#/plugins/thermy");
                },
              },
              ICONS.maximize(h, "size-3.5"),
            ),
            h(
              P.Button,
              {
                type: "button",
                variant: "ghost",
                size: "icon-xs",
                title: `Close (${toggleShortcut})`,
                "aria-label": "Close Thermy",
                onClick: () => setOpen?.(false),
              },
              ICONS.x(h, "size-3.5"),
            ),
          ),
        ),
        h(
          "div",
          { className: "flex min-h-0 flex-1 flex-col" },
          h(ThermyChatPane, {
            state,
            sessionMode: "overlay",
            scopeKind: effectiveScope.scopeKind,
            scopeId: effectiveScope.scopeId,
            scopeLabel: effectiveScope.label,
            pendingSwitchBanner,
            routeContext: route
              ? {
                  ...route,
                  surface: "corner",
                  ...(uiView ? { view: uiView } : {}),
                }
              : {
                  hash: "#/",
                  path: "#/",
                  label: "Thermite",
                  surface: "corner",
                  ...(uiView ? { view: uiView } : {}),
                },
            navigate: handleOverlayNavigate,
            compact: true,
            showAttach: true,
            composerKind: "corner",
            placeholder: `Ask about ${contextShort}…`,
          }),
        ),
      ),
      h(ThermyPageViewerHost, { navigate: slotCtx.navigate }),
    );
  }

  return function ThermyCornerSurface({ slotCtx }) {
    return slotCtx?.cornerOpen
      ? h(ThermyCornerOpen, { slotCtx })
      : h(ThermyCornerClosed, { slotCtx });
  };
}

// =============================================================================
// Surface 5: Setup › Thermy (`setup.section`)
// General | Bot plugins (allowlisted first-class fxbot plugins ONLY) | Memories
// =============================================================================

function makeSetupSection(rt, store, ui) {
  const { createElement: h, Fragment, useState, useEffect } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const { useThermyState } = ui;

  return function ThermySetupSection({ navigate }) {
    const state = useThermyState();
    const [sectionTab, setSectionTab] = useState("general");
    const [pluginView, setPluginView] = useState("installed");
    const [pluginQuery, setPluginQuery] = useState("");
    const [memDraft, setMemDraft] = useState("");
    const [instructionsDraft, setInstructionsDraft] = useState(
      () => state.config?.instructions ?? "",
    );
    const [instructionsDirty, setInstructionsDirty] = useState(false);
    const [soulDraft, setSoulDraft] = useState(() => state.config?.soulOverride ?? "");
    const [soulDirty, setSoulDirty] = useState(false);
    const [idleMinutesDraft, setIdleMinutesDraft] = useState(() =>
      String(state.config?.idleCompactMinutes ?? 30),
    );
    const [idleTokensDraft, setIdleTokensDraft] = useState(() =>
      String(state.config?.idleCompactTokens ?? 30000),
    );
    const [compactDirty, setCompactDirty] = useState(false);
    const [customModelDraft, setCustomModelDraft] = useState("");
    const [customReviewerDraft, setCustomReviewerDraft] = useState("");
    const [savedNotice, setSavedNotice] = useState("");

    useEffect(() => {
      void store.ensureSurface("setup");
    }, []);

    useEffect(() => {
      if (!instructionsDirty) {
        setInstructionsDraft(state.config?.instructions ?? "");
      }
    }, [state.config?.instructions, instructionsDirty]);

    useEffect(() => {
      if (!soulDirty) {
        setSoulDraft(state.config?.soulOverride ?? "");
      }
    }, [state.config?.soulOverride, soulDirty]);

    useEffect(() => {
      if (!compactDirty) {
        setIdleMinutesDraft(String(state.config?.idleCompactMinutes ?? 30));
        setIdleTokensDraft(String(state.config?.idleCompactTokens ?? 30000));
      }
    }, [state.config?.idleCompactMinutes, state.config?.idleCompactTokens, compactDirty]);

    const notifySaved = (msg) => {
      setSavedNotice(msg);
      window.setTimeout(() => setSavedNotice(""), 2400);
    };

    const providers = state.providers ?? [];
    const activeProviderId =
      state.config?.providerId ||
      providers.find((p) => p.isDefault && p.enabled !== false)?.id ||
      providers.find((p) => p.enabled !== false)?.id ||
      providers[0]?.id ||
      "";
    const activeProvider = providers.find((p) => p.id === activeProviderId) ?? providers[0] ?? null;
    const reviewerProviderId = state.permissions?.reviewerProvider || activeProviderId;
    const reviewerProvider =
      providers.find((p) => p.id === reviewerProviderId) ?? activeProvider ?? null;

    useEffect(() => {
      if (activeProviderId) {
        void store.loadProviderModels(activeProviderId);
      }
    }, [activeProviderId]);

    useEffect(() => {
      if (reviewerProviderId && reviewerProviderId !== activeProviderId) {
        void store.loadProviderModels(reviewerProviderId);
      }
    }, [reviewerProviderId, activeProviderId]);

    const liveProviderModels = state.providerModelsById?.[activeProviderId] ?? [];
    const staticProviderModels = extractProviderModelIds(activeProvider);
    const providerModels = Array.from(new Set([...liveProviderModels, ...staticProviderModels]));
    const isLoadingModels = Boolean(
      activeProviderId && state.providerModelsLoading?.[activeProviderId],
    );
    const currentModel =
      state.config?.model ||
      state.status?.model ||
      activeProvider?.defaultModel ||
      providerModels[0] ||
      "";
    const activeModelOptions = Array.from(
      new Set([...(currentModel ? [currentModel] : []), ...providerModels]),
    );

    const liveReviewerModels = state.providerModelsById?.[reviewerProviderId] ?? [];
    const staticReviewerModels = extractProviderModelIds(reviewerProvider);
    const isLoadingReviewerModels = Boolean(
      reviewerProviderId && state.providerModelsLoading?.[reviewerProviderId],
    );
    const currentReviewerModel = state.permissions?.reviewerModel || "";
    const reviewerModelOptions = Array.from(
      new Set([
        ...(currentReviewerModel ? [currentReviewerModel] : []),
        ...liveReviewerModels,
        ...staticReviewerModels,
        ...providerModels,
        ...providers.flatMap((p) => [
          ...(state.providerModelsById?.[p.id] ?? []),
          ...extractProviderModelIds(p),
        ]),
      ]),
    );

    useEffect(() => {
      setCustomModelDraft(currentModel);
    }, [currentModel]);

    useEffect(() => {
      setCustomReviewerDraft(currentReviewerModel);
    }, [currentReviewerModel]);

    const activeModeAbout =
      PERMISSION_MODES.find((m) => m.value === state.permissions?.mode)?.about ?? "";

    const allowedPlugins = (state.botPlugins ?? []).filter((p) => p.allowed !== false);
    const installedPlugins = allowedPlugins.filter((p) => p.installed);
    const browseablePlugins = allowedPlugins.filter(
      (p) =>
        !p.installed &&
        (!pluginQuery.trim() ||
          String(p.name ?? "")
            .toLowerCase()
            .includes(pluginQuery.toLowerCase()) ||
          String(p.summary ?? "")
            .toLowerCase()
            .includes(pluginQuery.toLowerCase())),
    );

    const withDefaultProviderPatch = (patch) => ({
      ...(activeProviderId && !state.config?.providerId ? { providerId: activeProviderId } : {}),
      ...patch,
    });
    const effectiveReviewerProviderId = reviewerProviderId || activeProviderId;
    const effectiveSoulSource =
      state.config?.effectiveSoulSource === "override" ||
      state.config?.effectiveSoulSource === "external_plugin"
        ? state.config.effectiveSoulSource
        : state.config?.soulOverride && String(state.config.soulOverride).trim()
          ? "override"
          : "default";
    const soulFoldTitle =
      effectiveSoulSource === "override"
        ? "Thermy Soul · Custom override"
        : effectiveSoulSource === "external_plugin"
          ? "Thermy Soul · External plugin"
          : "Thermy Soul";
    const defaultSoulPlaceholder =
      state.config?.defaultSoul ||
      "Using Thermite default Soul (auto-updates with releases). Enter custom persona text to override.";
    const isNoModel = computeIsNoModel(state.status, {
      enabledProviders: state.providersLoaded
        ? providers.filter((p) => p.enabled !== false).length
        : undefined,
    });
    const autoBriefInbox =
      state.config?.autoBriefInbox !== undefined ? Boolean(state.config.autoBriefInbox) : true;
    const autoBriefHome =
      state.config?.autoBriefHome !== undefined ? Boolean(state.config.autoBriefHome) : true;
    const autoBriefEffort = state.config?.autoBriefEffort || "low";
    const autoBriefKinds = Array.isArray(state.config?.autoBriefKinds)
      ? state.config.autoBriefKinds
      : [];
    const enabledKindGroupsCount = REACTION_KIND_GROUPS.filter((g) =>
      isReactionGroupEnabled(autoBriefKinds, g),
    ).length;

    return h(
      "div",
      { className: "flex flex-col gap-6" },
      h(M.Tabs, {
        label: "Thermy settings",
        chosen: sectionTab,
        onChoose: (id) => setSectionTab(id),
        tabs: [
          { id: "general", label: "General" },
          { id: "plugins", label: "Bot plugins", count: installedPlugins.length },
          { id: "memories", label: "Memories", count: (state.memories ?? []).length },
        ],
      }),
      savedNotice &&
        h(
          M.Callout,
          { tone: "good", className: "py-2" },
          h("span", { className: "text-xs font-medium text-good" }, savedNotice),
        ),
      state.sendingError && h(M.Wrong, { said: state.sendingError }),
      sectionTab === "general" &&
        h(
          "div",
          { className: "flex flex-col gap-6" },
          h(
            M.Group,
            {
              title: "Model & instructions",
              about:
                "Thermy runs in-process on fxbot using providers connected in Setup › Providers.",
            },
            providers.length > 0 &&
              h(
                M.Field,
                {
                  label: "Provider",
                  htmlFor: "thermy-provider",
                  help: "Synced automatically from Setup › Providers. Credentials stay on the server.",
                },
                h(
                  M.Select,
                  {
                    id: "thermy-provider",
                    value: activeProviderId,
                    onChange: async (e) => {
                      const nextId = e.target.value;
                      const nextPrv = providers.find((p) => p.id === nextId);
                      const fetched = await store.loadProviderModels(nextId);
                      const staticIds = extractProviderModelIds(nextPrv);
                      const nextModel = nextPrv?.defaultModel || fetched[0] || staticIds[0] || "";
                      const ok = await store.updateConfig({
                        providerId: nextId,
                        ...(nextModel ? { model: nextModel } : {}),
                      });
                      if (ok) notifySaved(`Switched provider to ${nextPrv?.name || nextId}.`);
                    },
                  },
                  ...providers.map((p) =>
                    h(P.NativeSelectOption, { key: p.id, value: p.id }, p.name || p.id),
                  ),
                ),
              ),
            h(
              M.Field,
              {
                label: "Model",
                htmlFor: "thermy-model",
                help: "Default model used for Thermy chats, Inbox briefings, and Inbox replies.",
              },
              activeModelOptions.length > 0
                ? h(
                    "div",
                    { className: "flex flex-col gap-1" },
                    h(
                      M.Select,
                      {
                        id: "thermy-model",
                        value: currentModel,
                        onChange: async (e) => {
                          const ok = await store.updateConfig(
                            withDefaultProviderPatch({ model: e.target.value }),
                          );
                          if (ok) notifySaved(`Updated model to ${e.target.value}.`);
                        },
                      },
                      ...activeModelOptions.map((m) =>
                        h(P.NativeSelectOption, { key: m, value: m }, m),
                      ),
                    ),
                    isLoadingModels &&
                      h("span", { className: "text-xs text-quiet" }, "Loading live models…"),
                  )
                : h(
                    "div",
                    { className: "flex flex-col gap-1" },
                    h(M.TextInput, {
                      id: "thermy-model",
                      value: customModelDraft,
                      disabled: isLoadingModels,
                      placeholder: isLoadingModels ? "Loading models…" : "e.g. claude-sonnet-4-6",
                      onChange: (e) => setCustomModelDraft(e.target.value),
                      onBlur: async (e) => {
                        const next = e.target.value.trim();
                        if (next && next !== currentModel) {
                          const ok = await store.updateConfig(
                            withDefaultProviderPatch({ model: next }),
                          );
                          if (ok) notifySaved(`Updated model to ${next}.`);
                        }
                      },
                    }),
                    isLoadingModels &&
                      h("span", { className: "text-xs text-quiet" }, "Loading live models…"),
                  ),
            ),
            h(
              M.Field,
              {
                label: "Thinking effort",
                help: "How hard Thermy thinks before answering. Higher is slower and uses more tokens.",
              },
              h(M.Segmented, {
                label: "Thinking effort",
                options: EFFORT_OPTIONS,
                chosen: state.config?.effort || "default",
                onChoose: async (next) => {
                  const ok = await store.updateConfig(withDefaultProviderPatch({ effort: next }));
                  if (ok) notifySaved(`Thinking effort set to ${next}.`);
                },
              }),
            ),
            h(
              M.Field,
              {
                label: "Instructions",
                htmlFor: "thermy-instructions",
                help: "Persistent guidance included in every Thermy chat and Inbox thread.",
              },
              h(
                "div",
                { className: "flex flex-col gap-2" },
                h(M.TextArea, {
                  id: "thermy-instructions",
                  rows: 3,
                  value: instructionsDraft,
                  onChange: (e) => {
                    setInstructionsDraft(e.target.value);
                    setInstructionsDirty(true);
                  },
                }),
                instructionsDirty &&
                  h(
                    "div",
                    { className: "flex items-center gap-2" },
                    h(
                      P.Button,
                      {
                        type: "button",
                        size: "xs",
                        onClick: async () => {
                          const ok = await store.updateConfig(
                            withDefaultProviderPatch({ instructions: instructionsDraft }),
                          );
                          if (ok) {
                            setInstructionsDirty(false);
                            notifySaved("Saved instructions.");
                          }
                        },
                      },
                      "Save instructions",
                    ),
                    h(
                      P.Button,
                      {
                        type: "button",
                        size: "xs",
                        variant: "ghost",
                        onClick: () => {
                          setInstructionsDraft(state.config?.instructions ?? "");
                          setInstructionsDirty(false);
                        },
                      },
                      "Cancel",
                    ),
                  ),
              ),
            ),
            h(
              M.Fold,
              { title: soulFoldTitle },
              h(
                "div",
                { className: "flex flex-col gap-3", "data-testid": "thermy-soul-section" },
                h(
                  "div",
                  { className: "flex flex-wrap items-center gap-2 text-xs text-soft" },
                  effectiveSoulSource === "override" &&
                    h(
                      P.Badge,
                      { variant: "outline", className: "text-[11px] text-soft" },
                      "Custom override",
                    ),
                  effectiveSoulSource === "external_plugin" &&
                    h(
                      P.Badge,
                      { variant: "outline", className: "text-[11px] text-soft" },
                      "External plugin",
                    ),
                  h(
                    "span",
                    null,
                    effectiveSoulSource === "override"
                      ? "Custom Soul override is active and persists across upgrades."
                      : effectiveSoulSource === "external_plugin"
                        ? "Persona text is deferred to the owner-enabled external soul plugin."
                        : "Using Thermite default Soul (auto-updates with Thermite releases).",
                  ),
                ),
                h(M.TextArea, {
                  id: "thermy-soul-override",
                  "aria-label": "Thermy Soul override",
                  rows: 5,
                  value: soulDraft,
                  placeholder: defaultSoulPlaceholder,
                  onChange: (e) => {
                    setSoulDraft(e.target.value);
                    setSoulDirty(true);
                  },
                }),
                h(
                  "div",
                  { className: "flex flex-wrap items-center gap-2" },
                  h(
                    P.Button,
                    {
                      type: "button",
                      size: "xs",
                      disabled: !soulDirty,
                      onClick: async () => {
                        const trimmed = soulDraft.trim();
                        const ok = await store.updateConfig(
                          withDefaultProviderPatch({ soulOverride: trimmed ? trimmed : null }),
                        );
                        if (ok) {
                          setSoulDirty(false);
                          notifySaved(
                            trimmed ? "Saved custom Thermy Soul." : "Reset Thermy Soul to default.",
                          );
                        }
                      },
                    },
                    "Save Soul",
                  ),
                  h(
                    P.Button,
                    {
                      type: "button",
                      size: "xs",
                      variant: "outline",
                      disabled: effectiveSoulSource !== "override" && !soulDraft.trim(),
                      onClick: async () => {
                        const ok = await store.updateConfig(
                          withDefaultProviderPatch({ soulOverride: null }),
                        );
                        if (ok) {
                          setSoulDraft("");
                          setSoulDirty(false);
                          notifySaved("Reset Thermy Soul to default.");
                        }
                      },
                    },
                    "Reset to default",
                  ),
                  soulDirty &&
                    h(
                      P.Button,
                      {
                        type: "button",
                        size: "xs",
                        variant: "ghost",
                        onClick: () => {
                          setSoulDraft(state.config?.soulOverride ?? "");
                          setSoulDirty(false);
                        },
                      },
                      "Cancel",
                    ),
                ),
              ),
            ),
            h(
              "div",
              null,
              h(
                M.TextLink,
                {
                  href: "#/setup/providers",
                  onClick: (e) => {
                    if (navigate) {
                      e.preventDefault();
                      navigate("#/setup/providers");
                    }
                  },
                  className: "text-xs",
                },
                "Manage providers",
              ),
            ),
          ),
          h(
            M.Group,
            {
              title: "Event reactions",
              about:
                "Automatically explain incoming Inbox flags and keep your Morning Desk Home summary written in plain English using strict read-only scope.",
            },
            h(
              "div",
              {
                "data-testid": "thermy-event-reactions-group",
                className: "flex flex-col gap-4",
              },
              isNoModel &&
                h(
                  M.Callout,
                  {
                    tone: "neutral",
                    action: h(
                      M.TextLink,
                      {
                        href: "#/setup/providers",
                        onClick: (e) => {
                          if (navigate) {
                            e.preventDefault();
                            navigate("#/setup/providers");
                          }
                        },
                        className: "text-xs font-medium whitespace-nowrap",
                      },
                      "Setup › Providers",
                    ),
                  },
                  h(
                    "span",
                    { className: "text-xs text-soft" },
                    "Automatic Inbox briefings and Morning Desk summaries pause with zero idle cost until a model provider is connected.",
                  ),
                ),
              h(
                "div",
                {
                  className:
                    "flex items-start justify-between gap-4 rounded-md border border-border bg-background px-3.5 py-3",
                  style: { maxWidth: 540 },
                },
                h(
                  "div",
                  { className: "flex min-w-0 flex-col gap-1" },
                  h(
                    "label",
                    {
                      htmlFor: "thermy-auto-brief-switch",
                      className: "text-sm font-semibold text-foreground",
                    },
                    "Auto-explain Inbox items",
                  ),
                  h(
                    "p",
                    { className: "text-xs leading-relaxed text-soft" },
                    "Investigates new open Needs under a strict read-only, run-scoped grant (web tools off). Thermy never resolves holds or modifies runs automatically.",
                  ),
                ),
                h(P.Switch, {
                  id: "thermy-auto-brief-switch",
                  "data-testid": "thermy-auto-brief-switch",
                  checked: autoBriefInbox,
                  onCheckedChange: async (checked) => {
                    const next = Boolean(checked);
                    const ok = await store.updateConfig(
                      withDefaultProviderPatch({ autoBriefInbox: next }),
                    );
                    if (ok) {
                      notifySaved(
                        next
                          ? "Enabled automatic Inbox briefings."
                          : "Disabled automatic Inbox briefings. Manual Explain stays available.",
                      );
                    }
                  },
                  className: "mt-0.5 shrink-0",
                }),
              ),
              h(
                "div",
                {
                  className:
                    "flex items-start justify-between gap-4 rounded-md border border-border bg-background px-3.5 py-3",
                  style: { maxWidth: 540 },
                },
                h(
                  "div",
                  { className: "flex min-w-0 flex-col gap-1" },
                  h(
                    "label",
                    {
                      htmlFor: "thermy-auto-home-switch",
                      className: "text-sm font-semibold text-foreground",
                    },
                    "Auto-write Morning Desk summary",
                  ),
                  h(
                    "p",
                    { className: "text-xs leading-relaxed text-soft" },
                    "Keeps the Home overview written in plain English when runs or holds change (tool-free synthesis, debounced, zero tokens when the lab is quiet).",
                  ),
                ),
                h(P.Switch, {
                  id: "thermy-auto-home-switch",
                  "data-testid": "thermy-auto-home-switch",
                  checked: autoBriefHome,
                  onCheckedChange: async (checked) => {
                    const next = Boolean(checked);
                    const ok = await store.updateConfig(
                      withDefaultProviderPatch({ autoBriefHome: next }),
                    );
                    if (ok) {
                      void store.refreshBriefing();
                      notifySaved(
                        next
                          ? "Enabled automatic Morning Desk summary."
                          : "Disabled automatic Morning Desk summary. Home now shows a clean live snapshot.",
                      );
                    }
                  },
                  className: "mt-0.5 shrink-0",
                }),
              ),
              h(
                M.Field,
                {
                  label: "Briefing effort",
                  htmlFor: "thermy-auto-brief-effort",
                  help: "Shared across Inbox and Morning Desk briefings. Reuses Thermy's configured provider and model so Inbox follow-ups continue the same session.",
                },
                h(
                  "div",
                  { className: "flex flex-col gap-1.5" },
                  h(
                    M.Select,
                    {
                      id: "thermy-auto-brief-effort",
                      "data-testid": "thermy-auto-brief-effort",
                      disabled: (!autoBriefInbox && !autoBriefHome) || isNoModel,
                      value: autoBriefEffort,
                      onChange: async (e) => {
                        const val = e.target.value;
                        const ok = await store.updateConfig(
                          withDefaultProviderPatch({ autoBriefEffort: val }),
                        );
                        if (ok) notifySaved(`Briefing effort set to ${val}.`);
                      },
                    },
                    ...AUTO_BRIEF_EFFORT_OPTIONS.map((opt) =>
                      h(P.NativeSelectOption, { key: opt.value, value: opt.value }, opt.label),
                    ),
                  ),
                  h(
                    "span",
                    { className: "text-xs text-quiet" },
                    isNoModel
                      ? "Uses Thermy's model once connected in Setup › Providers."
                      : `Runs on ${currentModel || "Thermy's active model"} (same session as Inbox follow-up replies).`,
                  ),
                ),
              ),
              h(
                "div",
                { style: { maxWidth: 540 } },
                h(
                  M.Fold,
                  {
                    title: `Trigger rules & limits (${enabledKindGroupsCount}/${REACTION_KIND_GROUPS.length} alert types)`,
                  },
                  h(
                    "div",
                    {
                      "data-testid": "thermy-trigger-rules-fold",
                      className: "flex flex-col gap-3",
                    },
                    h(
                      M.HairlineList,
                      null,
                      ...REACTION_KIND_GROUPS.map((group) => {
                        const enabled = isReactionGroupEnabled(autoBriefKinds, group);
                        return h(
                          "label",
                          {
                            key: group.id,
                            className:
                              "flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm hover:bg-muted/50",
                          },
                          h(P.Checkbox, {
                            checked: enabled,
                            disabled: !autoBriefInbox,
                            onCheckedChange: async (checked) => {
                              const nextChecked = Boolean(checked);
                              const computed = computeNextAutoBriefKinds(
                                autoBriefKinds,
                                group,
                                nextChecked,
                              );
                              if (computed.empty) {
                                const ok = await store.updateConfig(
                                  withDefaultProviderPatch({
                                    autoBriefInbox: false,
                                    autoBriefKinds: [],
                                  }),
                                );
                                if (ok) {
                                  notifySaved(
                                    "Disabled automatic Inbox briefings (no alert types selected).",
                                  );
                                }
                                return;
                              }
                              const ok = await store.updateConfig(
                                withDefaultProviderPatch({ autoBriefKinds: computed.kinds }),
                              );
                              if (ok) {
                                notifySaved(
                                  `${nextChecked ? "Enabled" : "Disabled"} ${group.label}.`,
                                );
                              }
                            },
                            className: "mt-0.5",
                          }),
                          h(
                            "span",
                            { className: "flex min-w-0 flex-col gap-0.5" },
                            h(
                              "span",
                              { className: "text-xs font-medium text-foreground" },
                              group.label,
                            ),
                            h(
                              "span",
                              { className: "font-mono text-[11px] text-quiet" },
                              group.kinds.join(" · "),
                            ),
                          ),
                        );
                      }),
                    ),
                    h(M.Facts, {
                      facts: [
                        {
                          label: "Inbox reactor",
                          value:
                            "1 active turn (leaves 3 interactive slots) · 120s limit · cancels on resolve or reply",
                        },
                        {
                          label: "Morning Desk",
                          value:
                            "Tool-free single-shot synthesis · 15s urgent / 5m routine cooldown · 0 tokens when quiet",
                        },
                        {
                          label: "Spend guard",
                          value: "Shares Thermy's daily spend cap · logged distinctly in Explorer",
                        },
                      ],
                    }),
                  ),
                ),
              ),
            ),
          ),
          h(
            M.Group,
            {
              title: "Permissions",
              about: "Choose what Thermy can change without asking you first.",
            },
            h(
              M.Field,
              {
                label: "Mode",
                help: "Read-only checks always run automatically. Background Inbox briefings stay read-only regardless of mode.",
              },
              h(
                "div",
                { className: "flex flex-col gap-2" },
                h(M.Segmented, {
                  label: "Permission mode",
                  options: PERMISSION_MODES.map((m) => ({ value: m.value, label: m.label })),
                  chosen: state.permissions?.mode || "ask",
                  onChoose: async (next) => {
                    const reviewerModel = currentReviewerModel || reviewerModelOptions[0] || "";
                    const ok = await store.setPermissionMode({
                      mode: next,
                      ...(next === "auto" && effectiveReviewerProviderId && reviewerModel
                        ? {
                            reviewerProvider: effectiveReviewerProviderId,
                            reviewerModel,
                          }
                        : {}),
                    });
                    if (ok) notifySaved(`Permissions set to ${next}.`);
                  },
                }),
                h("p", { className: "text-xs text-soft" }, activeModeAbout),
              ),
            ),
            state.permissions?.mode === "auto" &&
              h(
                Fragment,
                null,
                h(
                  M.Field,
                  {
                    label: "Reviewer model",
                    htmlFor: "thermy-reviewer-model",
                    help: "Checks changes against your request in Auto mode and asks you when unsure.",
                  },
                  reviewerModelOptions.length > 0
                    ? h(
                        "div",
                        { className: "flex flex-col gap-1" },
                        h(
                          M.Select,
                          {
                            id: "thermy-reviewer-model",
                            value: currentReviewerModel || reviewerModelOptions[0] || "",
                            onChange: async (e) => {
                              const ok = await store.setPermissionMode({
                                mode: "auto",
                                ...(effectiveReviewerProviderId
                                  ? { reviewerProvider: effectiveReviewerProviderId }
                                  : {}),
                                reviewerModel: e.target.value,
                              });
                              if (ok) notifySaved(`Reviewer model set to ${e.target.value}.`);
                            },
                          },
                          ...reviewerModelOptions.map((m) =>
                            h(P.NativeSelectOption, { key: m, value: m }, m),
                          ),
                        ),
                        isLoadingReviewerModels &&
                          h("span", { className: "text-xs text-quiet" }, "Loading live models…"),
                      )
                    : h(M.TextInput, {
                        id: "thermy-reviewer-model",
                        value: customReviewerDraft,
                        disabled: isLoadingReviewerModels,
                        placeholder: isLoadingReviewerModels
                          ? "Loading models…"
                          : "Enter reviewer model id",
                        onChange: (e) => setCustomReviewerDraft(e.target.value),
                        onBlur: async (e) => {
                          const next = e.target.value.trim();
                          if (next && next !== currentReviewerModel) {
                            const ok = await store.setPermissionMode({
                              mode: "auto",
                              ...(effectiveReviewerProviderId
                                ? { reviewerProvider: effectiveReviewerProviderId }
                                : {}),
                              reviewerModel: next,
                            });
                            if (ok) notifySaved(`Reviewer model set to ${next}.`);
                          }
                        },
                      }),
                ),
                h(
                  M.Field,
                  {
                    label: "Reviewer effort",
                    help: "Higher effort thinks longer before approving or escalating.",
                  },
                  h(M.Segmented, {
                    label: "Reviewer effort",
                    options: REVIEWER_EFFORT_OPTIONS,
                    chosen: state.permissions?.reviewerEffort || "low",
                    onChoose: async (next) => {
                      const ok = await store.setPermissionMode({
                        mode: "auto",
                        reviewerEffort: next,
                      });
                      if (ok) notifySaved(`Reviewer effort set to ${next}.`);
                    },
                  }),
                ),
              ),
            h(
              "div",
              { className: "flex flex-col gap-2", style: { maxWidth: 540 } },
              h(
                "span",
                { className: "text-sm font-semibold text-foreground" },
                `Always allowed (${(state.permissions?.rules ?? []).length})`,
              ),
              (state.permissions?.rules ?? []).length === 0
                ? h(
                    "p",
                    { className: "border-y py-3 text-xs text-soft" },
                    "No standing allow rules saved. Thermy will ask before making changes.",
                  )
                : h(
                    M.HairlineList,
                    null,
                    ...(state.permissions?.rules ?? []).map((rule) =>
                      h(
                        "div",
                        {
                          key: rule.id,
                          className: "flex items-center justify-between gap-3 px-2.5 py-2 text-xs",
                        },
                        h(
                          "span",
                          { className: "flex min-w-0 items-center gap-2" },
                          h(
                            "code",
                            { className: "truncate font-mono font-medium text-foreground" },
                            rule.tool,
                          ),
                          h(
                            "span",
                            { className: "shrink-0 text-quiet" },
                            formatRelativeTime(rule.addedAt),
                          ),
                        ),
                        h(
                          P.Button,
                          {
                            type: "button",
                            variant: "ghost",
                            size: "xs",
                            onClick: async () => {
                              const ok = await store.deletePermissionRule(rule.id);
                              if (ok) notifySaved(`Removed allow rule for ${rule.tool}.`);
                            },
                            className: "text-xs text-soft hover:text-foreground",
                          },
                          "Remove",
                        ),
                      ),
                    ),
                  ),
            ),
          ),
          h(
            M.Group,
            {
              title: "Compaction",
              about:
                "Summarize idle threads automatically so long general and campaign chats stay within context limits.",
            },
            h(
              "div",
              {
                className: "grid gap-4 sm:grid-cols-2",
                style: { maxWidth: 480 },
                "data-testid": "thermy-compaction-group",
              },
              h(
                M.Field,
                {
                  label: "Idle timeout (min)",
                  htmlFor: "thermy-idle-compact-minutes",
                  help: "Minutes of inactivity before idle compaction runs (5–1440; default 30; set 0 to disable).",
                },
                h(M.TextInput, {
                  id: "thermy-idle-compact-minutes",
                  type: "number",
                  min: 0,
                  max: 1440,
                  step: 1,
                  value: idleMinutesDraft,
                  onChange: (e) => {
                    setIdleMinutesDraft(e.target.value);
                    setCompactDirty(true);
                  },
                  className: "font-mono tabular-nums",
                  style: { maxWidth: 160 },
                }),
              ),
              h(
                M.Field,
                {
                  label: "Min tokens",
                  htmlFor: "thermy-idle-compact-tokens",
                  help: "Minimum estimated tokens before idle compaction triggers (1,000–1,000,000; default 30000).",
                },
                h(M.TextInput, {
                  id: "thermy-idle-compact-tokens",
                  type: "number",
                  min: 1000,
                  max: 1000000,
                  step: 1000,
                  value: idleTokensDraft,
                  onChange: (e) => {
                    setIdleTokensDraft(e.target.value);
                    setCompactDirty(true);
                  },
                  className: "font-mono tabular-nums",
                  style: { maxWidth: 160 },
                }),
              ),
            ),
            compactDirty &&
              h(
                "div",
                { className: "flex items-center gap-2" },
                h(
                  P.Button,
                  {
                    type: "button",
                    size: "xs",
                    onClick: async () => {
                      const mins = Number.parseInt(String(idleMinutesDraft).trim(), 10);
                      const toks = Number.parseInt(String(idleTokensDraft).trim(), 10);
                      if (!Number.isFinite(mins) || (mins !== 0 && (mins < 5 || mins > 1440))) {
                        store.update({
                          sendingError:
                            "Idle timeout must be 0 (off) or between 5 and 1440 minutes.",
                        });
                        return;
                      }
                      if (!Number.isFinite(toks) || toks < 1000 || toks > 1000000) {
                        store.update({
                          sendingError: "Min tokens must be between 1000 and 1000000.",
                        });
                        return;
                      }
                      store.update({ sendingError: "" });
                      const ok = await store.updateConfig(
                        withDefaultProviderPatch({
                          idleCompactMinutes: mins,
                          idleCompactTokens: toks,
                        }),
                      );
                      if (ok) {
                        setCompactDirty(false);
                        notifySaved("Saved compaction settings.");
                      }
                    },
                  },
                  "Save compaction",
                ),
                h(
                  P.Button,
                  {
                    type: "button",
                    size: "xs",
                    variant: "ghost",
                    onClick: () => {
                      setIdleMinutesDraft(String(state.config?.idleCompactMinutes ?? 30));
                      setIdleTokensDraft(String(state.config?.idleCompactTokens ?? 30000));
                      setCompactDirty(false);
                    },
                  },
                  "Cancel",
                ),
              ),
          ),
          h(
            M.Group,
            { title: "Status", about: "Bot connection and action boundaries." },
            h(M.Facts, {
              facts: [
                {
                  label: "Runtime",
                  value: h(
                    M.Status,
                    { tone: state.status?.ready ? "good" : "needs" },
                    state.status?.ready
                      ? `Connected · ${state.status.backend || "fxbot"}`
                      : state.status?.degradedReason || "Awaiting model",
                  ),
                },
                {
                  label: "Event reactors",
                  value: h(
                    M.Status,
                    {
                      tone: isNoModel ? "needs" : autoBriefInbox || autoBriefHome ? "good" : "none",
                    },
                    isNoModel
                      ? "Paused · no provider"
                      : autoBriefInbox && autoBriefHome
                        ? "Active · Inbox & Morning Desk synced"
                        : autoBriefInbox
                          ? "Active · Inbox only"
                          : autoBriefHome
                            ? "Active · Morning Desk only"
                            : "Off · manual refresh only",
                  ),
                },
                {
                  label: "Scope",
                  value:
                    "Runs, campaigns, machines, and knowledge. Cannot read credentials or judge attempts.",
                },
                {
                  label: "Audit trail",
                  value: h(
                    M.TextLink,
                    { href: "#/explorer", className: "text-xs" },
                    "Inspect Thermy actions in Explorer",
                  ),
                },
              ],
            }),
          ),
        ),
      sectionTab === "plugins" &&
        h(
          "div",
          { className: "flex flex-col gap-5", style: { maxWidth: 680 } },
          h(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            h(
              "p",
              { className: "text-sm text-soft" },
              "Enable vetted first-class fxbot plugins, MCP servers, and skills on Thermy.",
            ),
            h(M.Segmented, {
              label: "Bot plugins view",
              small: true,
              chosen: pluginView,
              onChoose: setPluginView,
              options: [
                { value: "installed", label: `Installed (${installedPlugins.length})` },
                { value: "browse", label: "Browse" },
              ],
            }),
          ),
          pluginView === "installed"
            ? h(
                M.HairlineList,
                null,
                ...installedPlugins.map((plugin) =>
                  h(
                    "div",
                    {
                      key: plugin.id,
                      className: "flex items-center justify-between gap-4 px-3 py-3 text-sm",
                    },
                    h(
                      "div",
                      { className: "flex min-w-0 flex-col gap-0.5" },
                      h(
                        "div",
                        { className: "flex items-center gap-2" },
                        h(
                          "span",
                          { className: "font-mono text-[13px] font-semibold text-foreground" },
                          plugin.name,
                        ),
                        h(
                          "span",
                          { className: "text-xs text-quiet" },
                          plugin.status || plugin.kind,
                        ),
                      ),
                      h("p", { className: "text-xs text-soft" }, plugin.summary),
                    ),
                    h(
                      "div",
                      { className: "flex shrink-0 items-center gap-2" },
                      plugin.core
                        ? h(
                            "div",
                            { className: "flex items-center gap-2" },
                            plugin.id === "thermite-web" &&
                              h(
                                M.TextLink,
                                { href: "#/setup/web", className: "text-xs" },
                                "Setup › Web",
                              ),
                            h("span", { className: "font-mono text-[11px] text-quiet" }, "Core"),
                          )
                        : h(P.Switch, {
                            "aria-label": `Toggle ${plugin.name}`,
                            checked: Boolean(plugin.enabled),
                            onCheckedChange: async (on) => {
                              const ok = await store.toggleBotPlugin(plugin.id, on);
                              if (ok) {
                                notifySaved(
                                  `${on ? "Enabled" : "Disabled"} ${plugin.name} on Thermy.`,
                                );
                              }
                            },
                          }),
                    ),
                  ),
                ),
              )
            : h(
                "div",
                { className: "flex flex-col gap-5" },
                h(
                  "div",
                  { className: "relative", style: { maxWidth: 420 } },
                  h(
                    "span",
                    {
                      className:
                        "pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-quiet",
                      "aria-hidden": "true",
                    },
                    ICONS.search(h, "size-3.5"),
                  ),
                  h(M.TextInput, {
                    "aria-label": "Search allowlisted fxbot plugins",
                    placeholder: "Search allowlisted fxbot plugins…",
                    value: pluginQuery,
                    onChange: (e) => setPluginQuery(e.target.value),
                    className: "h-8 pl-8 text-base sm:text-xs",
                  }),
                ),
                browseablePlugins.length === 0
                  ? h(
                      "p",
                      { className: "border-y py-3 text-xs text-soft" },
                      "All allowlisted plugins in this filter are already enabled.",
                    )
                  : h(
                      M.HairlineList,
                      null,
                      ...browseablePlugins.map((plugin) =>
                        h(
                          "div",
                          {
                            key: plugin.id,
                            className: "flex items-center justify-between gap-4 px-3 py-3 text-sm",
                          },
                          h(
                            "div",
                            { className: "flex min-w-0 flex-col gap-0.5" },
                            h(
                              "div",
                              { className: "flex items-center gap-2" },
                              h(
                                "span",
                                {
                                  className: "font-mono text-[13px] font-semibold text-foreground",
                                },
                                plugin.name,
                              ),
                              h("span", { className: "text-xs text-quiet" }, plugin.kind),
                            ),
                            h("p", { className: "text-xs text-soft" }, plugin.summary),
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              size: "sm",
                              variant: "outline",
                              onClick: async () => {
                                const ok = await store.toggleBotPlugin(plugin.id, true);
                                if (ok) notifySaved(`Enabled ${plugin.name} on Thermy.`);
                              },
                            },
                            "Enable",
                          ),
                        ),
                      ),
                    ),
                h(
                  "p",
                  { className: "text-xs text-quiet" },
                  "Only vetted first-class fxbot plugins are available here. Arbitrary third-party code repositories are disabled.",
                ),
              ),
        ),
      sectionTab === "memories" &&
        h(
          "div",
          { className: "flex flex-col gap-4", style: { maxWidth: 680 } },
          h(
            "p",
            { className: "text-sm text-soft" },
            "Facts Thermy remembers across chats and Inbox threads.",
          ),
          h(
            "form",
            {
              className: "flex flex-wrap items-center gap-2",
              onSubmit: async (e) => {
                e.preventDefault();
                if (await store.addMemory(memDraft)) {
                  setMemDraft("");
                  notifySaved("Saved memory.");
                }
              },
            },
            h(M.TextInput, {
              "aria-label": "New memory",
              placeholder: "Add something Thermy should remember…",
              value: memDraft,
              onChange: (e) => setMemDraft(e.target.value),
              className: "h-8 min-w-0 flex-1 text-base sm:text-xs",
            }),
            h(
              P.Button,
              { type: "submit", size: "sm", variant: "outline", disabled: !memDraft.trim() },
              "Add memory",
            ),
          ),
          (state.memories ?? []).length === 0
            ? h("p", { className: "border-y py-3 text-xs text-soft" }, "No memories saved yet.")
            : h(
                M.HairlineList,
                null,
                ...(state.memories ?? []).map((mem) =>
                  h(
                    "div",
                    {
                      key: mem.id,
                      className: "flex items-start justify-between gap-4 px-3 py-3 text-sm",
                    },
                    h(
                      "div",
                      { className: "flex min-w-0 flex-col gap-1" },
                      h("p", { className: "leading-relaxed text-foreground" }, mem.text),
                      h(
                        "span",
                        { className: "text-xs text-quiet" },
                        `${formatRelativeTime(mem.updatedAt)} · ${mem.by || "Thermy"}`,
                      ),
                    ),
                    h(
                      P.Button,
                      {
                        type: "button",
                        variant: "ghost",
                        size: "xs",
                        onClick: async () => {
                          if (await store.deleteMemory(mem.id)) notifySaved("Removed memory.");
                        },
                        className: "shrink-0 text-xs text-soft hover:text-foreground",
                      },
                      "Forget",
                    ),
                  ),
                ),
              ),
        ),
    );
  };
}

// =============================================================================
// Surface 6: Guided Campaign Setup Studio (`campaign.guided`)
// Step 2A (fresh guided) & Step 2B (template / blank-mode guided)
// =============================================================================

function makeGuidedCampaignSurface(rt, store, ui) {
  const { createElement: h, useEffect, useRef } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const {
    useThermyState,
    useChatModule,
    ThermyAvatar,
    TurnsStream,
    MarkdownText,
    PermissionCallCard,
    FxbotComposer,
    ThermyPageViewerHost,
  } = ui;

  return function ThermyCampaignGuidedPane({ slotCtx }) {
    const state = useThermyState();
    const chatMod = useChatModule();
    const ctx = slotCtx?.guidedCampaignContext;
    const navigate = slotCtx?.navigate;
    const viewportRef = useRef(null);

    const onApplyRef = useRef(ctx?.onApplyDraftPatch);
    onApplyRef.current = ctx?.onApplyDraftPatch;
    const onBindRef = useRef(ctx?.onBindGuidedSession);
    onBindRef.current = ctx?.onBindGuidedSession;

    const draftId = typeof ctx?.draftId === "string" ? ctx.draftId.trim() : "";
    const linkedSessionId =
      typeof ctx?.guidedSessionId === "string" ? ctx.guidedSessionId.trim() : "";
    const linkedScopeId = typeof ctx?.guidedScopeId === "string" ? ctx.guidedScopeId.trim() : "";
    const contextKey = ctx
      ? `${ctx.entry}:${ctx.template?.id ?? ctx.blankMode ?? "fresh"}`
      : "none";
    const prevContextKeyRef = useRef(contextKey);
    const prevDraftIdRef = useRef(draftId);
    const didInitSessionRef = useRef(false);
    const ownsGuidedSessionRef = useRef(false);
    const lastHydratedKeyRef = useRef("");
    const lastBoundKeyRef = useRef("");
    const consumedInitialPromptRef = useRef("");

    useEffect(() => {
      store.setGuidedDraftHandler((patch) => {
        if (typeof onApplyRef.current === "function") {
          onApplyRef.current(patch);
        }
      });
      return () => {
        store.setGuidedDraftHandler(null);
      };
    }, []);

    useEffect(() => {
      void store.ensureSurface("guided");
      void store.pushUiContextNow();
      if (typeof rt?.subscribeUiView !== "function") return undefined;
      const unsub = rt.subscribeUiView(() => {
        store.scheduleUiContextPush(250);
      });
      return () => {
        unsub?.();
        store.cancelUiContextPush();
      };
    }, []);

    // Rehydrate linked session when resuming a draft; reset stale store sessions on unlinked or fresh visits.
    useEffect(() => {
      const prevKey = prevContextKeyRef.current;
      const prevDraft = prevDraftIdRef.current;
      prevContextKeyRef.current = contextKey;
      prevDraftIdRef.current = draftId;

      if (linkedSessionId || linkedScopeId) {
        didInitSessionRef.current = true;
        ownsGuidedSessionRef.current = false;
        const bindKey = `${linkedSessionId}|${linkedScopeId}`;
        lastBoundKeyRef.current = bindKey;
        const cur = store.getState();
        const needsHydrate =
          lastHydratedKeyRef.current !== bindKey &&
          (cur.guidedSessionId !== linkedSessionId ||
            (Boolean(linkedScopeId) && cur.guidedScopeId !== linkedScopeId));
        if (needsHydrate) {
          lastHydratedKeyRef.current = bindKey;
          consumedInitialPromptRef.current = "";
          void store.hydrateGuidedSession(linkedSessionId, linkedScopeId);
        }
        return;
      }

      if (draftId) {
        const justPersistedOwnedDraft =
          didInitSessionRef.current && ownsGuidedSessionRef.current && !prevDraft;
        didInitSessionRef.current = true;
        if (justPersistedOwnedDraft) return;
        // Unlinked draft (or switched to a different unlinked draft): clear any stale session from an earlier draft.
        ownsGuidedSessionRef.current = false;
        lastHydratedKeyRef.current = "";
        lastBoundKeyRef.current = "";
        consumedInitialPromptRef.current = "";
        store.resetGuidedSession();
        return;
      }

      if (!didInitSessionRef.current) {
        didInitSessionRef.current = true;
        ownsGuidedSessionRef.current = false;
        lastHydratedKeyRef.current = "";
        lastBoundKeyRef.current = "";
        consumedInitialPromptRef.current = "";
        store.resetGuidedSession();
        return;
      }

      if (shouldResetGuidedSessionOnContextChange(prevKey, contextKey)) {
        ownsGuidedSessionRef.current = false;
        lastHydratedKeyRef.current = "";
        lastBoundKeyRef.current = "";
        consumedInitialPromptRef.current = "";
        store.resetGuidedSession();
      }
    }, [contextKey, draftId, linkedSessionId, linkedScopeId]);

    // Persist newly created guided session binding back into the active Campaign Studio draft
    // strictly when this pane initiated the session (never for stale sessions from prior drafts).
    useEffect(() => {
      if (!ownsGuidedSessionRef.current) return;
      const sid = typeof state.guidedSessionId === "string" ? state.guidedSessionId.trim() : "";
      const scope = typeof state.guidedScopeId === "string" ? state.guidedScopeId.trim() : "";
      if (!sid || !scope) return;
      const key = `${sid}|${scope}`;
      if (key === lastBoundKeyRef.current) return;
      if (sid === linkedSessionId && scope === linkedScopeId) {
        lastBoundKeyRef.current = key;
        return;
      }
      lastBoundKeyRef.current = key;
      lastHydratedKeyRef.current = key;
      if (typeof onBindRef.current === "function") {
        onBindRef.current({ sessionId: sid, scopeId: scope });
      }
    }, [state.guidedSessionId, state.guidedScopeId, linkedSessionId, linkedScopeId]);

    if (!ctx) return null;

    const enabledProviders =
      Array.isArray(ctx.providers) && ctx.providers.length > 0
        ? ctx.providers.filter((p) => p && p.enabled !== false).length
        : state.providersLoaded
          ? (state.providers ?? []).filter((p) => p && p.enabled !== false).length
          : undefined;
    const isNoModel = computeIsNoModel(state.status, { enabledProviders });

    const guidedSid = state.guidedSessionId;
    const activeDetail = guidedSid
      ? (state.sessionDetails[guidedSid] ?? {
          id: guidedSid,
          title: "Campaign setup",
          current: true,
          turns: [],
        })
      : (state.sessionDetails.__guided_pending__ ?? {
          id: "",
          title: "Campaign setup",
          current: true,
          turns: [],
        });
    const turns = activeDetail.turns ?? [];
    const isStreaming = Boolean(
      state.streamingSessionId &&
        (state.streamingSessionId === activeDetail.id ||
          (!activeDetail.id && state.streamingSessionId === "__guided_pending__")),
    );
    const openAsks = (state.permissions?.asks ?? []).filter(
      (a) => a.state === "open" && (!activeDetail.id || a.sessionId === activeDetail.id),
    );

    const buildGuidedRouteContext = () => {
      const liveView = typeof rt?.getUiView === "function" ? rt.getUiView() : undefined;
      const dryRunSummary = ctx.dryRun
        ? ctx.dryRun.valid
          ? `valid (${(ctx.dryRun.warnings ?? []).length} warnings)`
          : `invalid: ${(ctx.dryRun.errors ?? []).slice(0, 3).join("; ")}`
        : ctx.dryRunBusy
          ? "running"
          : undefined;
      const draftYamlTrimmed =
        typeof ctx.draftYaml === "string" && ctx.draftYaml.trim()
          ? ctx.draftYaml.slice(0, 31_000)
          : undefined;
      const draftRepoTrimmed = typeof ctx.draftRepoUrl === "string" ? ctx.draftRepoUrl.trim() : "";
      const draftNameTrimmed = typeof ctx.draftName === "string" ? ctx.draftName.trim() : "";
      const draftDeviceTrimmed = typeof ctx.draftDevice === "string" ? ctx.draftDevice.trim() : "";
      const fallbackHash =
        ctx.entry === "template_guided"
          ? "#/campaigns/new?path=template-guided"
          : "#/campaigns/new?path=guided";
      const guidedLabel = ctx.template?.name
        ? `Campaign Setup · ${ctx.template.name}`
        : "Campaign Setup · Build with Thermy";
      return {
        hash: normalizeThermyRoutePath(
          typeof window !== "undefined" ? window.location?.hash : "",
          fallbackHash,
        ),
        label: guidedLabel.slice(0, 160),
        surface: "campaign_setup",
        ...(liveView ? { view: sanitizeUiViewForThermy(liveView) } : {}),
        campaignSetup: {
          entry: ctx.entry,
          ...(ctx.template?.id ? { templateId: ctx.template.id.slice(0, 128) } : {}),
          ...(ctx.blankMode ? { blankMode: ctx.blankMode } : {}),
          ...(draftNameTrimmed ? { draftName: draftNameTrimmed.slice(0, 160) } : {}),
          ...(ctx.draftMode ? { draftMode: ctx.draftMode } : {}),
          ...(draftDeviceTrimmed ? { draftDevice: draftDeviceTrimmed.slice(0, 64) } : {}),
          ...(draftRepoTrimmed ? { draftRepoUrl: draftRepoTrimmed.slice(0, 2048) } : {}),
          ...(draftYamlTrimmed ? { draftYaml: draftYamlTrimmed } : {}),
          ...(dryRunSummary ? { dryRunSummary: dryRunSummary.slice(0, 1000) } : {}),
        },
      };
    };

    const sendGuidedPrompt = (rawText, files) => {
      const clean = String(rawText ?? "").trim();
      if (!clean && (!Array.isArray(files) || files.length === 0)) return;
      if (isStreaming) return;
      ownsGuidedSessionRef.current = true;
      const effectiveSid = activeDetail.id || linkedSessionId || undefined;
      const effectiveScope = linkedScopeId || state.guidedScopeId || undefined;
      void store.sendMessage(clean, {
        target: "guided",
        files,
        sessionId: effectiveSid,
        ...(effectiveScope ? { scopeId: effectiveScope } : {}),
        routeContext: buildGuidedRouteContext(),
      });
    };

    const currentHash = typeof window !== "undefined" ? (window.location?.hash ?? "") : "";
    const templateHydrating = isGuidedTemplateHydrating(ctx, currentHash);

    const latestSendRef = useRef(sendGuidedPrompt);
    latestSendRef.current = sendGuidedPrompt;

    useEffect(() => {
      const handed = typeof ctx.initialPrompt === "string" ? ctx.initialPrompt.trim() : "";
      if (!handed || !state.booted || isNoModel || templateHydrating) return;
      if (consumedInitialPromptRef.current === handed) return;
      consumedInitialPromptRef.current = handed;
      latestSendRef.current(handed);
    }, [ctx.initialPrompt, state.booted, isNoModel, templateHydrating, ctx.template?.id]);

    const prevCountRef = useRef(turns.length);
    useEffect(() => {
      const prev = prevCountRef.current;
      prevCountRef.current = turns.length;
      if (turns.length > prev && viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
      }
    }, [activeDetail.id, turns.length]);

    if (isNoModel) {
      return h(
        "div",
        {
          "data-testid": "thermy-guided-no-provider",
          className: "flex min-h-0 flex-1 flex-col items-start justify-center gap-4 p-6",
        },
        h(
          "div",
          { className: "flex items-center gap-2.5" },
          h(
            "span",
            {
              className:
                "inline-flex size-9 items-center justify-center rounded-sm border border-border bg-sidebar",
            },
            h(ThermyAvatar, { size: "small", asleep: true }),
          ),
          h(
            "div",
            { className: "flex flex-col" },
            h(
              "strong",
              { className: "text-sm font-semibold text-foreground" },
              "Thermy needs a model provider",
            ),
            h(
              "span",
              { className: "text-xs text-quiet" },
              "Connect an API key or local endpoint before running guided setup",
            ),
          ),
        ),
        h(
          M.Callout,
          { tone: "needs", className: "w-full max-w-md px-3.5 py-3" },
          h(
            "p",
            { className: "text-xs leading-relaxed text-soft" },
            state.status?.degradedReason ||
              "Guided campaign setup uses Thermy to inspect your repository, check lab machines, and draft verified thermite.yaml. Connect a provider first, or continue directly in the full manual editor with your current draft intact.",
          ),
        ),
        h(
          "div",
          { className: "flex flex-wrap items-center gap-2" },
          h(
            M.Act,
            {
              look: "main",
              type: "button",
              onClick: () => {
                if (navigate) navigate("#/setup/providers");
                else if (typeof window !== "undefined") window.location.hash = "#/setup/providers";
              },
              className: "h-8 gap-1.5 px-3 text-xs",
            },
            ICONS.wrench(h, "size-3.5"),
            "Open Setup › Providers",
          ),
          h(
            M.Act,
            {
              type: "button",
              onClick: () => ctx.onOpenManual?.(),
              className: "h-8 gap-1.5 px-3 text-xs",
            },
            ICONS.sliders(h, "size-3.5"),
            "Continue in manual editor",
          ),
        ),
      );
    }

    const predefinedBriefing =
      ctx.entry === "template_guided" && ctx.template
        ? buildPredefinedTemplateBriefing(ctx.template)
        : ctx.entry === "template_guided" && ctx.blankMode
          ? buildPredefinedBlankModeBriefing(ctx.blankMode)
          : null;

    const repoUrlTrimmed = typeof ctx.draftRepoUrl === "string" ? ctx.draftRepoUrl.trim() : "";
    const gitCreds = Array.isArray(ctx.gitCredentials) ? ctx.gitCredentials : [];
    const credChoice = ctx.draftGitCredentialChoice || "auto";
    const credSuffix =
      credChoice && credChoice !== "auto" && credChoice !== "none"
        ? ` using gitCredentialId ${credChoice}`
        : "";

    const buildInspectPrompt = () =>
      ctx.template
        ? `Inspect ${repoUrlTrimmed}${credSuffix} and adapt ${ctx.template.name} to match my repository layout and online lab machines.`
        : `Inspect ${repoUrlTrimmed}${credSuffix}, check my online lab machines, and draft a verified thermite.yaml campaign for it.`;

    const starterChips =
      ctx.entry === "template_guided" && ctx.template
        ? ctx.draftMode === "research"
          ? [
              {
                label: "Tailor questions to my topic",
                prompt: `Help me tailor ${ctx.template.name}'s objective, working thesis, and graded questions to my research topic.`,
              },
              {
                label: "Adjust runtime floor & cooldown",
                prompt:
                  "Adjust the research pacing (minimum runtime floor and no-progress cooldown) for a focused first run.",
              },
            ]
          : [
              ...(repoUrlTrimmed
                ? [
                    {
                      label: "Inspect repo & adapt template",
                      prompt: buildInspectPrompt(),
                    },
                  ]
                : []),
              {
                label: "Match my online hardware",
                prompt: `Check my online machines and adapt ${ctx.template.name}'s device pool and commands to match.`,
              },
              {
                label: "Tighten correctness guards",
                prompt: `Review the verification checks and guards in ${ctx.template.name} and tighten them against shortcutting.`,
              },
              {
                label: "Explain editable paths & scoring",
                prompt: `Explain what agents can edit and how attempts are scored in ${ctx.template.name}.`,
              },
            ]
        : [
            {
              label: "Optimize a benchmark (Hill-Climb)",
              prompt:
                "Help me design a Hill-Climb campaign: check my online machines and ask what benchmark metric and correctness guards to use.",
            },
            {
              label: "Verify milestones (Goal mode)",
              prompt:
                "Help me design a Goal campaign with ordered compile, test, and metric milestones on my online machines.",
            },
            {
              label: "Literature & hypothesis survey (Research)",
              prompt:
                "Help me design a Research campaign running directly on Control with an objective, working thesis, and graded questions.",
            },
          ];

    const repoInputBlock =
      ctx.draftMode !== "research"
        ? h(
            "div",
            {
              className: "flex flex-col gap-2 rounded-sm border border-border bg-sidebar/50 p-3",
            },
            h(
              "div",
              { className: "flex flex-wrap items-center justify-between gap-2" },
              h(
                "label",
                {
                  htmlFor: "thermy-guided-repo-url",
                  className: "flex items-center gap-1.5 text-xs font-medium text-foreground",
                },
                ICONS.folderGit(h, "size-3.5 text-quiet"),
                h("span", null, "Repository URL"),
                h("span", { className: "font-normal text-quiet" }, "(optional)"),
              ),
            ),
            h(
              "div",
              { className: "flex flex-wrap items-center gap-2" },
              h(M.TextInput, {
                id: "thermy-guided-repo-url",
                placeholder: "https://github.com/org/repo (or leave blank for Auto Internal Repo)",
                value: ctx.draftRepoUrl ?? "",
                onChange: (e) => ctx.onChangeRepoUrl?.(e.target.value),
                className:
                  "h-8 min-w-[200px] max-w-none flex-1 bg-background font-mono text-base sm:text-xs",
              }),
              h(
                M.Act,
                {
                  look: "main",
                  type: "button",
                  disabled: isStreaming || !repoUrlTrimmed,
                  title: repoUrlTrimmed
                    ? undefined
                    : "Paste a Git repository URL above to inspect it",
                  "data-testid": "btn-thermy-inspect-adapt",
                  onClick: () => {
                    if (repoUrlTrimmed) sendGuidedPrompt(buildInspectPrompt());
                  },
                  className: "h-8 shrink-0 px-3 text-xs",
                },
                ctx.template ? "Inspect repo & adapt" : "Inspect repo",
              ),
            ),
            repoUrlTrimmed &&
              gitCreds.length > 0 &&
              h(
                "div",
                { className: "flex flex-wrap items-center gap-2 pt-0.5" },
                h(
                  "label",
                  {
                    htmlFor: "thermy-guided-git-credential",
                    className: "text-[11px] font-medium text-soft",
                  },
                  "Git credential",
                ),
                h(
                  M.Select,
                  {
                    id: "thermy-guided-git-credential",
                    "aria-label": "Git credential",
                    value: credChoice,
                    onChange: (e) => ctx.onChangeGitCredentialChoice?.(e.target.value),
                    className:
                      "max-w-xs flex-1 [&_select]:h-7 [&_select]:text-base sm:[&_select]:text-xs",
                  },
                  h(P.NativeSelectOption, { value: "auto" }, "Auto-match saved credential"),
                  h(P.NativeSelectOption, { value: "none" }, "No credential (public repo)"),
                  ...gitCreds.map((c) =>
                    h(
                      P.NativeSelectOption,
                      { key: c.id, value: c.id },
                      `${c.name} (${c.kind === "https_pat" ? "HTTPS PAT" : "SSH Key"})`,
                    ),
                  ),
                ),
              ),
          )
        : null;

    const chipsRow = h(
      "div",
      { className: "flex flex-wrap gap-1.5" },
      ...starterChips.map((chip) =>
        h(
          "button",
          {
            key: chip.label,
            type: "button",
            disabled: isStreaming,
            onClick: () => sendGuidedPrompt(chip.prompt),
            className:
              "cursor-pointer rounded-sm border border-border bg-sidebar/60 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-brand-accent hover:bg-muted/50 disabled:opacity-50",
          },
          chip.label,
        ),
      ),
    );

    const activeGuidedScope = linkedScopeId || state.guidedScopeId || "";

    return h(
      "div",
      {
        "data-testid": "thermy-guided-studio-pane",
        className: "flex min-h-0 flex-1 flex-col overflow-hidden bg-background",
      },
      draftId &&
        activeGuidedScope &&
        h(
          "div",
          {
            "data-testid": "guided-resumed-session-bar",
            className:
              "flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header/70 px-4 py-2 text-xs",
          },
          h(
            "span",
            { className: "inline-flex min-w-0 items-center gap-2 text-soft" },
            h(M.Dot, { tone: "good", className: "size-1.5 shrink-0" }),
            h(
              "span",
              { className: "truncate" },
              "Linked session ",
              h("strong", { className: "font-mono text-foreground" }, activeGuidedScope),
            ),
          ),
          h("span", { className: "font-mono text-[11px] text-quiet" }, `Draft ${draftId}`),
        ),
      h(
        "div",
        {
          ref: viewportRef,
          className: "min-h-0 flex-1 overflow-y-auto p-4 sm:px-5",
        },
        h(
          "div",
          { className: "mx-auto flex w-full max-w-2xl flex-col gap-5" },
          templateHydrating
            ? h(
                "div",
                {
                  "data-testid": "thermy-template-loading",
                  className:
                    "flex items-center gap-2.5 rounded-md border border-border bg-card p-4 text-xs text-soft",
                },
                h(
                  "span",
                  {
                    className:
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar",
                  },
                  h(ThermyAvatar, { size: "small" }),
                ),
                h("span", null, "Loading starter template…"),
              )
            : predefinedBriefing
              ? h(
                  "div",
                  {
                    "data-testid": "thermy-template-briefing",
                    className: "flex flex-col gap-3.5",
                  },
                  h(
                    "div",
                    { className: "flex items-start gap-2.5" },
                    h(
                      "span",
                      {
                        className:
                          "mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar",
                      },
                      h(ThermyAvatar, { size: "small" }),
                    ),
                    h(
                      "div",
                      {
                        className:
                          "flex min-w-0 flex-1 flex-col gap-3 rounded-md border border-border bg-card p-4 text-xs leading-relaxed text-foreground",
                      },
                      h(MarkdownText, {
                        text: predefinedBriefing,
                        chatMod,
                        navigate: slotCtx.navigate,
                      }),
                      repoInputBlock,
                      chipsRow,
                    ),
                  ),
                )
              : h(
                  "div",
                  {
                    className: "flex flex-col gap-3.5 rounded-md border border-border bg-card p-4",
                  },
                  h(
                    "div",
                    { className: "flex items-start gap-2.5" },
                    h(
                      "span",
                      {
                        className:
                          "mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar",
                      },
                      h(ThermyAvatar, { size: "small" }),
                    ),
                    h(
                      "div",
                      { className: "flex min-w-0 flex-1 flex-col gap-1" },
                      h(
                        "strong",
                        { className: "text-sm font-semibold text-foreground" },
                        "What are we building or investigating?",
                      ),
                      h(
                        "p",
                        { className: "text-xs leading-relaxed text-soft" },
                        "Describe your benchmark, goal milestones, or research question — or paste a repository URL. I'll inspect the repo, match your online hardware, draft verified ",
                        h("span", { className: "font-mono text-foreground" }, "thermite.yaml"),
                        " on the right, and never launch without you.",
                      ),
                    ),
                  ),
                  repoInputBlock,
                  chipsRow,
                ),
          turns.length > 0 && h(TurnsStream, { turns, chatMod, navigate: slotCtx.navigate }),
          ctx.lastPatchSummary &&
            turns.length > 0 &&
            h(
              "div",
              {
                "data-testid": "thermy-guided-synced-notice",
                className:
                  "inline-flex w-fit items-center gap-1.5 rounded-sm border border-good-edge bg-good-tint/40 px-2.5 py-1 text-[11px] text-good",
              },
              ICONS.check(h, "size-3 shrink-0"),
              h("span", null, `Synced to Live Draft: ${ctx.lastPatchSummary}`),
            ),
        ),
      ),
      openAsks.length > 0 &&
        h(
          "div",
          { className: "mx-auto grid w-full max-w-2xl gap-2 px-4 pb-2.5 sm:px-5" },
          ...openAsks.map((ask) =>
            h(PermissionCallCard, {
              key: ask.id,
              ask,
              compact: true,
              onResolve: (ans, note) => store.resolveAsk(ask.id, ans, note),
            }),
          ),
        ),
      h(
        "div",
        {
          className: "flex-none border-t border-border bg-surface-header/60 px-4 py-3 sm:px-5",
        },
        h(
          "div",
          { className: "mx-auto flex w-full max-w-2xl flex-col gap-1.5" },
          state.sendingError && h(M.Wrong, { said: state.sendingError }),
          h(FxbotComposer, {
            state,
            composerKind: "campaign-setup",
            showAttach: true,
            streaming: isStreaming,
            onStop: () => void store.stopTurn(activeDetail.id),
            placeholder:
              ctx.entry === "template_guided"
                ? "Ask Thermy to adjust commands, guards, compute pool, or runtime…"
                : "Describe your repo, benchmark, or research question…",
            onSend: (text, files) => sendGuidedPrompt(text, files),
          }),
          h(
            "div",
            {
              className:
                "flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-quiet",
            },
            h(
              "span",
              null,
              "Thermy drafts & validates ",
              h("span", { className: "font-mono" }, "thermite.yaml"),
              " — only you launch the run.",
            ),
            h("span", null, "Enter to send · Shift+Enter for newline"),
          ),
        ),
      ),
      h(ThermyPageViewerHost, { navigate }),
    );
  };
}

// =============================================================================
// Plugin Registration Entrypoint
// =============================================================================

export function registerThermyUi(runtime, opts) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt || typeof rt.registerTab !== "function" || typeof rt.registerSlot !== "function") {
    return () => {};
  }

  const h = rt.React.createElement;
  const store = createThermyStore(rt);
  const ui = makeSharedUi(rt, store);

  const HomeSurface = makeHomeSurface(rt, store, ui);
  const InboxScreen = makeInboxScreen(rt, store, ui);
  const WorkbenchScreen = makeWorkbenchScreen(rt, store, ui);
  const CornerSurface = makeCornerSurface(rt, store, ui);
  const SetupSection = makeSetupSection(rt, store, ui);
  const GuidedCampaignSurface = makeGuidedCampaignSurface(rt, store, ui);

  const InboxNavIcon = ({ className }) => ICONS.inbox(h, className || "size-4");
  const FlameNavIcon = ({ className }) => ICONS.flame(h, className || "size-4");

  const undoInbox = rt.registerTab({
    id: "inbox",
    label: "Inbox",
    pluginName: PLUGIN_NAME,
    icon: InboxNavIcon,
    endComponent: ui.InboxUnreadBadge,
    navSection: "primary",
    navOrder: 10,
    suppressesCorner: true,
    hidesHomeNeedsBadge: true,
    composerSelector: '[data-thermy-composer="inbox"]',
    layout: "workbench",
    showInNav: true,
    render: (tabCtx) => h(InboxScreen, { navigate: tabCtx.navigate, query: tabCtx.query }),
  });

  const undoThermy = rt.registerTab({
    id: "thermy",
    label: "Thermy",
    pluginName: PLUGIN_NAME,
    iconNode: h(ui.ThermyNavGlyph),
    navSection: "primary",
    navOrder: 20,
    suppressesCorner: true,
    composerSelector: '[data-thermy-composer="inline"]',
    layout: "workbench",
    showInNav: true,
    render: (tabCtx) => h(WorkbenchScreen, { navigate: tabCtx.navigate }),
  });

  const undoHome = rt.registerSlot({
    id: "thermy-home",
    slot: "home.main",
    pluginName: PLUGIN_NAME,
    order: 10,
    suppressesCorner: true,
    composerSelector: '[data-thermy-composer="inline"]',
    render: (slotCtx) => h(HomeSurface, { slotCtx }),
  });

  const undoCorner = rt.registerSlot({
    id: "thermy-corner",
    slot: "shell.corner",
    pluginName: PLUGIN_NAME,
    order: 10,
    render: (slotCtx) => h(CornerSurface, { slotCtx }),
  });

  let lastGuidedReady;
  let lastGuidedStatusNote;
  let undoGuided = () => {};
  const computeGuidedReadiness = (st) => {
    const noModel = computeIsNoModel(st.status);
    return noModel
      ? {
          ready: false,
          statusNote:
            st.status?.degradedReason ||
            "Connect a model provider in Setup › Providers before running guided setup.",
        }
      : { ready: true, statusNote: undefined };
  };
  const syncGuidedSlot = () => {
    const next = computeGuidedReadiness(store.getState());
    if (next.ready === lastGuidedReady && next.statusNote === lastGuidedStatusNote) return;
    lastGuidedReady = next.ready;
    lastGuidedStatusNote = next.statusNote;
    undoGuided = rt.registerSlot({
      id: "thermy-campaign-guided",
      slot: "campaign.guided",
      pluginName: PLUGIN_NAME,
      label: "Thermy",
      iconNode: h(ui.ThermyNavGlyph),
      order: 10,
      suppressesCorner: true,
      composerSelector: '[data-thermy-composer="campaign-setup"]',
      ready: next.ready,
      ...(next.statusNote ? { statusNote: next.statusNote } : {}),
      render: (slotCtx) => h(GuidedCampaignSurface, { slotCtx }),
    });
  };
  syncGuidedSlot();
  const unsubGuidedReadiness = store.subscribe(syncGuidedSlot);

  const undoSetup = rt.registerSlot({
    id: "thermy",
    slot: "setup.section",
    label: "Thermy",
    icon: FlameNavIcon,
    pluginName: PLUGIN_NAME,
    order: 5,
    width: "wide",
    render: (slotCtx) => h(SetupSection, { navigate: slotCtx.navigate }),
  });

  // Lazy non-Thermy boot (Decision 3A): run ONLY 1 lightweight `thermy.status` (< 50 ms)
  // and open 0 SSE sockets until a Thermy surface mounts or the corner popover opens.
  if (opts?.eagerBootstrap) {
    void store.bootstrap();
  } else {
    void store.bootLight();
  }

  return () => {
    unsubGuidedReadiness?.();
    store.dispose();
    undoInbox?.();
    undoThermy?.();
    undoHome?.();
    undoCorner?.();
    undoGuided?.();
    undoSetup?.();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerThermyUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
