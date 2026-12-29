// Zero-bare-import browser ESM module served at /v1/plugins/notebooks/ui.js.
// Consumes React, Magnesium parts/primitives, client, registerTab, and registerSlot
// from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "notebooks";
const TAB_ID = "notebooks";
const KERNEL_POLL_MS = 5_000;
const FOCUS_REFRESH_COOLDOWN_MS = 2_000;
const DEFAULT_NOTEBOOK_IMAGE = "quay.io/jupyter/minimal-notebook:python-3.12";

function errMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

function is403(err) {
  return err?.code === "FORBIDDEN" || err?.status === 403;
}

function sanitizeSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .replaceAll(":", "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildKernelSpecId(machineId, deviceIdsOrId) {
  if (!machineId) return "python3";
  if (Array.isArray(deviceIdsOrId)) {
    const clean = deviceIdsOrId.filter(Boolean);
    if (clean.length > 1) {
      return `thermite-${sanitizeSlug(machineId)}-all-gpus`;
    }
    return `thermite-${sanitizeSlug(machineId)}-${sanitizeSlug(clean[0] || "cpu:0")}`;
  }
  return `thermite-${sanitizeSlug(machineId)}-${sanitizeSlug(deviceIdsOrId || "cpu:0")}`;
}

export function resolveDisplayKernelSpec(
  sessionKernelSpec,
  targetKernelSpec,
  machineId,
  deviceIdsOrId,
) {
  if (typeof sessionKernelSpec === "string" && sessionKernelSpec.startsWith("thermite-")) {
    return sessionKernelSpec;
  }
  return targetKernelSpec || buildKernelSpecId(machineId, deviceIdsOrId);
}

function evaluateNotebookPermissions(grant) {
  if (!grant) {
    return { canRead: true, canWrite: true, canExecute: true, isReadOnly: false };
  }
  const caps = Array.isArray(grant.capabilities) ? grant.capabilities : [];
  if (caps.includes("*") || caps.includes("notebooks:*")) {
    return { canRead: true, canWrite: true, canExecute: true, isReadOnly: false };
  }
  const canRead = caps.includes("notebooks:read");
  const canWrite = caps.includes("notebooks:write");
  const canExecute = caps.includes("notebooks:execute");
  return { canRead, canWrite, canExecute, isReadOnly: !canWrite && !canExecute };
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${Math.round(n)} B`;
}

function formatIdleDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function formatIdleLimit(idleTimeoutSec) {
  const sec = Number(idleTimeoutSec);
  if (!Number.isFinite(sec) || sec <= 0) return "manual";
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

function kernelStatusMeta(state) {
  if (state === "idle") return { tone: "good", label: "Idle" };
  if (state === "busy") return { tone: "working", label: "Busy" };
  if (state === "starting" || state === "restarting") return { tone: "working", label: "Starting" };
  if (state === "disconnected") return { tone: "wrong", label: "Disconnected" };
  return { tone: "none", label: "Stopped" };
}

function formatClientKind(kind) {
  if (kind === "vscode") return "VS Code";
  if (kind === "mcp") return "MCP";
  if (kind === "cli") return "CLI";
  if (kind === "api") return "API";
  return "Notebook 7";
}

function isActiveSessionState(state) {
  return state === "starting" || state === "idle" || state === "busy" || state === "restarting";
}

function normalizeTitleToFilename(title) {
  const clean = String(title || "notebook").trim() || "notebook";
  return clean.endsWith(".ipynb") ? clean : `${clean}.ipynb`;
}

function readQueryParams(ctxQuery) {
  const parse = (raw) => {
    if (!raw || typeof raw !== "string") return null;
    const qs = raw.startsWith("?") ? raw.slice(1) : raw;
    try {
      const sp = new URLSearchParams(qs);
      return {
        notebook: sp.get("notebook")?.trim() || "",
        machine: sp.get("machine")?.trim() || "",
        run: sp.get("run")?.trim() || "",
        isNew: sp.get("new") === "1",
      };
    } catch {
      return null;
    }
  };
  const fromCtx = parse(ctxQuery);
  if (fromCtx && (fromCtx.notebook || fromCtx.machine || fromCtx.run || fromCtx.isNew)) {
    return fromCtx;
  }
  if (typeof window !== "undefined" && typeof window.location?.hash === "string") {
    const idx = window.location.hash.indexOf("?");
    if (idx >= 0) {
      const fromHash = parse(window.location.hash.slice(idx + 1));
      if (fromHash) return fromHash;
    }
  }
  return { notebook: "", machine: "", run: "", isNew: false };
}

export function formatCompactImage(image) {
  const raw = String(image || "").trim();
  if (!raw) return "";
  const match = raw.match(/^(.*@sha256:)([a-f0-9]{16,})$/i);
  if (match) {
    return `${match[1]}${match[2].slice(0, 12)}…`;
  }
  return raw;
}

export function buildTargetOptions(machines, currentSession = null) {
  const list = Array.isArray(machines) ? machines : [];
  const options = [];
  const ownSessionActive =
    currentSession && isActiveSessionState(currentSession.state) ? currentSession : null;
  const ownDeviceIds = new Set(
    ownSessionActive && Array.isArray(ownSessionActive.deviceIds)
      ? ownSessionActive.deviceIds.filter(Boolean)
      : [],
  );
  const ownPerDeviceShare =
    ownSessionActive && ownDeviceIds.size > 0
      ? ownDeviceIds.size > 1
        ? 1000
        : Math.max(0, Number(ownSessionActive.milliShare) || 1000)
      : 0;

  for (const m of list) {
    if (!m?.machineId) continue;
    const mName = m.name || m.machineId;
    const eligible =
      m.status === "online" &&
      Boolean(m.wallPassed) &&
      !m.degraded &&
      m.runtimeCapabilities?.notebooksSupported === true;
    const needsUpgrade =
      m.status === "online" &&
      Boolean(m.wallPassed) &&
      !m.degraded &&
      m.runtimeCapabilities?.notebooksSupported !== true;
    const wallPlugin = m.wallPlugin || "wall-container";
    const wallBoundary = wallPlugin === "wall-host" ? "app" : "container";
    const wallDefaultImage = m.runtimeCapabilities?.defaultImage || "";
    const allowEgress = m.runtimeCapabilities?.allowNotebookEgress === true;
    const devices =
      Array.isArray(m.devices) && m.devices.length > 0
        ? m.devices
        : [{ id: "cpu:0", kind: "cpu", name: "CPU" }];
    const statusSuffix = eligible
      ? ""
      : needsUpgrade
        ? " [upgrade runner]"
        : m.status !== "online"
          ? " [offline]"
          : " [unavailable]";

    const telemetryById = new Map();
    if (Array.isArray(m.telemetry)) {
      for (const t of m.telemetry) {
        if (t?.id) telemetryById.set(t.id, t);
      }
    }
    const isDeviceBusyForShare = (devId, shareMilli, isCpu) => {
      if (isCpu) return false;
      const tel = telemetryById.get(devId);
      if (!tel) return false;
      const holdsOwnLease = ownSessionActive?.machineId === m.machineId && ownDeviceIds.has(devId);
      const alloc = Math.max(
        0,
        (Number(tel.allocatedMilliShare) || 0) - (holdsOwnLease ? ownPerDeviceShare : 0),
      );
      const slots = Math.max(0, (Number(tel.activeSlots) || 0) - (holdsOwnLease ? 1 : 0));
      const hasExclusive = slots > 0 && (tel.isolationMode === "exclusive" || alloc >= 1000);
      if (hasExclusive) return true;
      if (shareMilli >= 1000) return alloc > 0 || slots > 0;
      return alloc + shareMilli > 1000;
    };

    const gpuDevs = [];
    const cpuDevs = [];
    for (const dev of devices) {
      const devId = dev.id || "cpu:0";
      const isCpu =
        String(dev.kind || "").toLowerCase() === "cpu" || devId.toLowerCase().startsWith("cpu");
      if (isCpu) cpuDevs.push(dev);
      else gpuDevs.push(dev);
    }

    if (gpuDevs.length > 1) {
      const gpuIds = gpuDevs.map((d) => d.id);
      const totalVramGiB = gpuDevs.reduce(
        (sum, d) =>
          sum +
          (Number.isFinite(Number(d.memoryBytes)) && Number(d.memoryBytes) > 0
            ? Number(d.memoryBytes) / (1024 * 1024 * 1024)
            : 0),
        0,
      );
      const gpuLabel = gpuDevs[0]?.name || "GPU";
      const milliShare = gpuIds.length * 1000;
      const busyGpuIds = gpuIds.filter((id) => isDeviceBusyForShare(id, 1000, false));
      const freeGpuCount = gpuIds.length - busyGpuIds.length;
      const busy = busyGpuIds.length > 0;
      const available = eligible && !busy;
      const busySuffix =
        eligible && busy
          ? freeGpuCount > 0
            ? ` · ${freeGpuCount}/${gpuIds.length} GPUs free`
            : " · busy"
          : "";
      options.push({
        id: `${m.machineId}|${gpuIds.join(",")}|${milliShare}`,
        machineId: m.machineId,
        machineName: mName,
        deviceId: gpuIds.join(", "),
        deviceIds: gpuIds,
        deviceLabel: `${gpuIds.length}x ${gpuLabel}`,
        isAllGpus: true,
        gpuMilliShare: milliShare,
        shareLabel: `All ${gpuIds.length} GPUs (${gpuIds.length}.0)`,
        shortShare: `All ${gpuIds.length} GPUs`,
        kernelspecId: buildKernelSpecId(m.machineId, gpuIds),
        shortTarget: `${mName} › All ${gpuIds.length} GPUs`,
        optionLabel: `${mName} · All GPUs (${gpuIds.length}x ${gpuLabel})${statusSuffix}${busySuffix}`,
        wallPlugin,
        wallBoundary,
        vramTotalGiB: totalVramGiB,
        defaultImage: "",
        wallDefaultImage,
        allowEgress,
        eligible,
        available,
        busyDeviceIds: busyGpuIds,
        needsUpgrade,
        status: m.status || "offline",
      });
    }

    for (const dev of [...gpuDevs, ...cpuDevs]) {
      const devId = dev.id || "cpu:0";
      const isCpu =
        String(dev.kind || "").toLowerCase() === "cpu" || devId.toLowerCase().startsWith("cpu");
      const vramTotalGiB =
        !isCpu && Number.isFinite(Number(dev.memoryBytes)) && Number(dev.memoryBytes) > 0
          ? Number(dev.memoryBytes) / (1024 * 1024 * 1024)
          : 0;
      const devLabel = dev.name || devId;
      const shares = isCpu
        ? [{ milliShare: 0, shareLabel: "CPU", shortShare: "CPU" }]
        : [
            {
              milliShare: 1000,
              shareLabel: "1.0 GPU",
              shortShare: "1.0 GPU",
            },
            ...(dev.fractionalCapabilities?.supported
              ? [{ milliShare: 500, shareLabel: "0.5 GPU", shortShare: "0.5 GPU" }]
              : []),
          ];

      for (const sh of shares) {
        const id = `${m.machineId}|${devId}|${sh.milliShare}`;
        const busy = isDeviceBusyForShare(devId, sh.milliShare, isCpu);
        const available = eligible && !busy;
        const busySuffix = eligible && busy ? " · busy" : "";
        options.push({
          id,
          machineId: m.machineId,
          machineName: mName,
          deviceId: devId,
          deviceIds: [devId],
          deviceLabel: devLabel,
          isAllGpus: false,
          gpuMilliShare: sh.milliShare,
          shareLabel: sh.shareLabel,
          shortShare: sh.shortShare,
          kernelspecId: buildKernelSpecId(m.machineId, [devId]),
          shortTarget: `${mName} › ${devId} · ${sh.shortShare}`,
          optionLabel: `${mName} · ${devId} · ${devLabel} (${sh.shortShare})${statusSuffix}${busySuffix}`,
          wallPlugin,
          wallBoundary,
          vramTotalGiB,
          defaultImage: "",
          wallDefaultImage,
          allowEgress,
          eligible,
          available,
          busyDeviceIds: busy ? [devId] : [],
          needsUpgrade,
          status: m.status || "offline",
        });
      }
    }
  }

  options.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    const aGpu = a.gpuMilliShare > 0 ? 1 : 0;
    const bGpu = b.gpuMilliShare > 0 ? 1 : 0;
    const aAvailGpu = aGpu && a.available ? 1 : 0;
    const bAvailGpu = bGpu && b.available ? 1 : 0;
    if (aAvailGpu !== bAvailGpu) return bAvailGpu - aAvailGpu;
    if (aGpu !== bGpu) return bGpu - aGpu;
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.isAllGpus !== b.isAllGpus) return a.isAllGpus ? -1 : 1;
    const byName = a.machineName.localeCompare(b.machineName);
    if (byName !== 0) return byName;
    const byDev = a.deviceId.localeCompare(b.deviceId);
    if (byDev !== 0) return byDev;
    return b.gpuMilliShare - a.gpuMilliShare;
  });

  return options;
}

export function resolveTargetOption(options, targetSpec) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const machineId = targetSpec?.machineId || "";
  const reqDevs = Array.isArray(targetSpec?.deviceIds) ? targetSpec.deviceIds.filter(Boolean) : [];
  const reqKey = [...reqDevs].sort().join(",");
  const milli = Number.isFinite(Number(targetSpec?.gpuMilliShare))
    ? Number(targetSpec.gpuMilliShare)
    : Number.isFinite(Number(targetSpec?.milliShare))
      ? Number(targetSpec.milliShare)
      : undefined;

  if (machineId && reqKey && milli !== undefined) {
    const exact = options.find(
      (o) =>
        o.machineId === machineId &&
        [...(o.deviceIds || [o.deviceId])].sort().join(",") === reqKey &&
        o.gpuMilliShare === milli,
    );
    if (exact) return exact;
  }
  if (machineId && reqKey) {
    const byDev = options.find(
      (o) =>
        o.machineId === machineId && [...(o.deviceIds || [o.deviceId])].sort().join(",") === reqKey,
    );
    if (byDev) return byDev;
  }
  if (machineId) {
    const byMachine = options.find((o) => o.machineId === machineId);
    if (byMachine) return byMachine;
  }
  return options.find((o) => o.eligible) || options[0] || null;
}

function readIsDarkDocument() {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root.classList.contains("dark")) return true;
  if (root.classList.contains("light")) return false;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

function makeIcons(rt) {
  const h = rt.React.createElement;
  const provided = rt.icons || {};
  const svgIcon = (shapes) =>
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
        ...shapes.map((s, idx) =>
          s.tag === "rect"
            ? h("rect", { key: idx, ...s.attrs })
            : s.tag === "circle"
              ? h("circle", { key: idx, ...s.attrs })
              : s.tag === "line"
                ? h("line", { key: idx, ...s.attrs })
                : s.tag === "polygon"
                  ? h("polygon", { key: idx, ...s.attrs })
                  : h("path", { key: idx, d: s.d }),
        ),
      );
    };

  return {
    NotebookPen:
      provided.NotebookPenIcon ||
      provided.NotebookPen ||
      svgIcon([
        { d: "M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4" },
        { d: "M2 6h4" },
        { d: "M2 10h4" },
        { d: "M2 14h4" },
        { d: "M2 18h4" },
        {
          d: "M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z",
        },
      ]),
    Plus: provided.PlusIcon || provided.Plus || svgIcon([{ d: "M5 12h14" }, { d: "M12 5v14" }]),
    Play:
      provided.PlayIcon ||
      provided.Play ||
      svgIcon([{ tag: "polygon", attrs: { points: "6 3 20 12 6 21 6 3" } }]),
    Square:
      provided.SquareIcon ||
      provided.Square ||
      svgIcon([{ tag: "rect", attrs: { width: "16", height: "16", x: "4", y: "4", rx: "2" } }]),
    RotateCw:
      provided.RotateCwIcon ||
      provided.RotateCw ||
      svgIcon([{ d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }, { d: "M21 3v5h-5" }]),
    Power:
      provided.PowerIcon ||
      provided.Power ||
      svgIcon([{ d: "M12 2v10" }, { d: "M18.4 6.6a9 9 0 1 1-12.77.04" }]),
    RefreshCw:
      provided.RefreshCwIcon ||
      provided.RefreshCw ||
      svgIcon([
        { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" },
        { d: "M21 3v5h-5" },
        { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" },
        { d: "M8 16H3v5" },
      ]),
    SlidersHorizontal:
      provided.SlidersHorizontalIcon ||
      provided.SlidersHorizontal ||
      svgIcon([
        { tag: "line", attrs: { x1: "21", x2: "14", y1: "4", y2: "4" } },
        { tag: "line", attrs: { x1: "10", x2: "3", y1: "4", y2: "4" } },
        { tag: "line", attrs: { x1: "21", x2: "12", y1: "12", y2: "12" } },
        { tag: "line", attrs: { x1: "8", x2: "3", y1: "12", y2: "12" } },
        { tag: "line", attrs: { x1: "21", x2: "16", y1: "20", y2: "20" } },
        { tag: "line", attrs: { x1: "12", x2: "3", y1: "20", y2: "20" } },
        { tag: "line", attrs: { x1: "14", x2: "14", y1: "2", y2: "6" } },
        { tag: "line", attrs: { x1: "8", x2: "8", y1: "10", y2: "14" } },
        { tag: "line", attrs: { x1: "16", x2: "16", y1: "18", y2: "22" } },
      ]),
    Plug:
      provided.PlugIcon ||
      provided.Plug ||
      svgIcon([
        { d: "M12 22v-5" },
        { d: "M9 8V2" },
        { d: "M15 8V2" },
        { d: "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" },
      ]),
    MoreHorizontal:
      provided.MoreHorizontalIcon ||
      provided.MoreHorizontal ||
      svgIcon([
        { tag: "circle", attrs: { cx: "12", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "19", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "5", cy: "12", r: "1" } },
      ]),
    PanelLeft:
      provided.PanelLeftIcon ||
      provided.PanelLeft ||
      svgIcon([
        { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2" } },
        { d: "M9 3v18" },
      ]),
    Search:
      provided.SearchIcon ||
      provided.Search ||
      svgIcon([{ tag: "circle", attrs: { cx: "11", cy: "11", r: "8" } }, { d: "m21 21-4.3-4.3" }]),
    X: provided.XIcon || provided.X || svgIcon([{ d: "M18 6 6 18" }, { d: "m6 6 12 12" }]),
    Check: provided.CheckIcon || provided.Check || svgIcon([{ d: "M20 6 9 17l-5-5" }]),
    Copy:
      provided.CopyIcon ||
      provided.Copy ||
      svgIcon([
        { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
        { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" },
      ]),
    Download:
      provided.DownloadIcon ||
      provided.Download ||
      svgIcon([
        { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" },
        { d: "m7 10 5 5 5-5" },
        { d: "M12 15V3" },
      ]),
    Upload:
      provided.UploadIcon ||
      provided.Upload ||
      svgIcon([
        { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" },
        { d: "m17 8-5-5-5 5" },
        { d: "M12 3v12" },
      ]),
    BookOpen:
      provided.BookOpenIcon ||
      provided.BookOpen ||
      svgIcon([
        { d: "M12 7v14" },
        {
          d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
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
    Cpu:
      provided.CpuIcon ||
      provided.Cpu ||
      svgIcon([
        { tag: "rect", attrs: { width: "16", height: "16", x: "4", y: "4", rx: "2" } },
        { tag: "rect", attrs: { width: "6", height: "6", x: "9", y: "9", rx: "1" } },
        { d: "M15 2v2" },
        { d: "M15 20v2" },
        { d: "M2 15h2" },
        { d: "M2 9h2" },
        { d: "M20 15h2" },
        { d: "M20 9h2" },
        { d: "M9 2v2" },
        { d: "M9 20v2" },
      ]),
    HardDrive:
      provided.HardDriveIcon ||
      provided.HardDrive ||
      svgIcon([
        { tag: "line", attrs: { x1: "22", x2: "2", y1: "12", y2: "12" } },
        {
          d: "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
        },
      ]),
    ShieldCheck:
      provided.ShieldCheckIcon ||
      provided.ShieldCheck ||
      svgIcon([
        {
          d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        },
        { d: "m9 12 2 2 4-4" },
      ]),
    FileText:
      provided.FileTextIcon ||
      provided.FileText ||
      svgIcon([
        { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" },
        { d: "M14 2v4a2 2 0 0 0 2 2h4" },
        { d: "M10 9H8" },
        { d: "M16 13H8" },
        { d: "M16 17H8" },
      ]),
    FileCode2:
      provided.FileCode2Icon ||
      provided.FileCode2 ||
      svgIcon([
        { d: "M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4" },
        { d: "M14 2v4a2 2 0 0 0 2 2h4" },
        { d: "m5 12-3 3 3 3" },
        { d: "m9 18 3-3-3-3" },
      ]),
    ExternalLink:
      provided.ExternalLinkIcon ||
      provided.ExternalLink ||
      svgIcon([
        { d: "M15 3h6v6" },
        { d: "M10 14 21 3" },
        { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" },
      ]),
    WifiOff:
      provided.WifiOffIcon ||
      provided.WifiOff ||
      svgIcon([
        { d: "M12 20h.01" },
        { d: "M8.5 16.429a5 5 0 0 1 7 0" },
        { d: "M5 12.859a10 10 0 0 1 5.17-2.69" },
        { d: "M19 12.859a10 10 0 0 0-2.007-1.523" },
        { d: "M2 8.82a15 15 0 0 1 4.177-2.643" },
        { d: "M22 8.82a15 15 0 0 0-11.288-3.764" },
        { d: "m2 2 20 20" },
      ]),
  };
}

function makeNotebooksRail(rt, icons) {
  const { React, magnesium } = rt;
  const h = React.createElement;
  const M = magnesium.parts;
  const P = magnesium.primitives;

  return function NotebooksRailContent({
    notebooks,
    machines,
    activeId,
    launcherOpen,
    canWrite,
    search,
    onSearch,
    onSelect,
    onNew,
    onClose,
  }) {
    const machineNames = new Map();
    for (const m of Array.isArray(machines) ? machines : []) {
      if (m?.machineId && m?.name) machineNames.set(m.machineId, m.name);
    }
    const q = (search || "").trim().toLowerCase();
    const filtered = notebooks.filter((nb) => {
      if (!q) return true;
      const machineId = nb.activeSession?.machineId || nb.defaultTarget?.machineId || "";
      const machineName = machineNames.get(machineId) || machineId;
      return (
        String(nb.title || "")
          .toLowerCase()
          .includes(q) ||
        String(nb.id || "")
          .toLowerCase()
          .includes(q) ||
        machineId.toLowerCase().includes(q) ||
        machineName.toLowerCase().includes(q)
      );
    });

    const running = filtered.filter(
      (nb) => nb.activeSession && nb.activeSession.state !== "stopped",
    );
    const others = filtered.filter(
      (nb) => !nb.activeSession || nb.activeSession.state === "stopped",
    );

    const renderRow = (nb) => {
      const selected = !launcherOpen && nb.id === activeId;
      const sess = nb.activeSession;
      const state = sess?.state || "stopped";
      const st = kernelStatusMeta(state);
      const rawMachineId = sess?.machineId || nb.defaultTarget?.machineId || "";
      const machineLabel = machineNames.get(rawMachineId) || rawMachineId || "preview";
      const rawDevs = (Array.isArray(sess?.deviceIds) &&
        sess.deviceIds.length > 0 &&
        sess.deviceIds) ||
        (Array.isArray(nb.defaultTarget?.deviceIds) &&
          nb.defaultTarget.deviceIds.length > 0 &&
          nb.defaultTarget.deviceIds) || ["cpu:0"];
      const devLabel = rawDevs.length > 1 ? `All ${rawDevs.length} GPUs` : rawDevs[0] || "cpu:0";
      const vramUsedBytes = sess?.telemetry?.vramUsedBytes;
      const rightMeta =
        state === "stopped"
          ? formatRelativeTime(nb.updatedAt)
          : Number.isFinite(Number(vramUsedBytes)) && Number(vramUsedBytes) > 0
            ? `${(Number(vramUsedBytes) / (1024 * 1024 * 1024)).toFixed(1)}G`
            : st.label;

      return h(
        "button",
        {
          key: nb.id,
          type: "button",
          "data-testid": `notebook-rail-item-${nb.id}`,
          "aria-current": selected ? "page" : undefined,
          onClick: () => onSelect(nb.id),
          className: `flex w-full min-w-0 cursor-pointer flex-col gap-0.5 px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
            selected
              ? "bg-chosen font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
              : "text-soft hover:bg-chosen/60 hover:text-foreground"
          }`,
        },
        h(
          "div",
          { className: "flex min-w-0 items-center gap-2" },
          h(M.Dot, { tone: st.tone, className: "size-1.5 shrink-0" }),
          h(
            "span",
            { className: "min-w-0 flex-1 truncate font-mono text-xs" },
            normalizeTitleToFilename(nb.title),
          ),
        ),
        h(
          "div",
          {
            className:
              "flex min-w-0 items-center justify-between gap-2 pl-3.5 font-mono text-[10.5px] font-normal text-quiet tabular-nums",
          },
          h("span", { className: "truncate" }, `${machineLabel} · ${devLabel}`),
          h("span", { className: "shrink-0" }, rightMeta),
        ),
      );
    };

    return h(
      "div",
      { className: "flex min-h-0 flex-1 flex-col" },
      h(
        "div",
        {
          className: "flex items-center justify-between gap-2 border-b border-border px-3 py-2.5",
        },
        h(
          "span",
          { className: "text-xs font-semibold text-foreground" },
          "Notebooks ",
          h("span", { className: "font-mono font-normal text-quiet" }, `(${notebooks.length})`),
        ),
        h(
          "div",
          { className: "flex shrink-0 items-center gap-1" },
          canWrite
            ? h(
                P.Button,
                {
                  type: "button",
                  size: "xs",
                  variant: "outline",
                  "data-testid": "notebooks-rail-new-btn",
                  onClick: onNew,
                  className: "h-6.5 gap-1 px-2 text-xs",
                },
                h(icons.Plus, { className: "size-3" }),
                "New",
              )
            : null,
          onClose
            ? h(
                P.Button,
                {
                  type: "button",
                  size: "icon-xs",
                  variant: "ghost",
                  "data-testid": "notebooks-mobile-rail-close",
                  "aria-label": "Close notebooks drawer",
                  onClick: onClose,
                  className: "size-6.5 text-quiet hover:text-foreground",
                },
                h(icons.X, { className: "size-3.5" }),
              )
            : null,
        ),
      ),
      h(
        "div",
        { className: "border-b border-border p-2.5" },
        h(
          "div",
          { className: "relative" },
          h(icons.Search, {
            className:
              "pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet",
          }),
          h(M.TextInput, {
            value: search,
            onChange: (e) => onSearch(e.target.value),
            placeholder: "Filter notebooks…",
            "aria-label": "Filter notebooks",
            className: "h-8 max-w-none pl-8 text-base sm:text-xs",
          }),
        ),
      ),
      h(
        "div",
        { className: "min-h-0 flex-1 overflow-y-auto py-2" },
        running.length > 0
          ? h(
              "div",
              { className: others.length > 0 ? "mb-3" : "" },
              h(
                "div",
                {
                  className:
                    "flex items-center justify-between px-3 py-1 font-mono text-[10.5px] font-semibold tracking-wide text-quiet uppercase",
                },
                h("span", null, "Running"),
                h("span", { className: "tabular-nums" }, String(running.length)),
              ),
              h("div", { className: "divide-y divide-border/60" }, ...running.map(renderRow)),
            )
          : null,
        others.length > 0
          ? h(
              "div",
              null,
              h(
                "div",
                {
                  className:
                    "flex items-center justify-between px-3 py-1 font-mono text-[10.5px] font-semibold tracking-wide text-quiet uppercase",
                },
                h("span", null, running.length > 0 ? "Stopped" : "Notebooks"),
                h("span", { className: "tabular-nums" }, String(others.length)),
              ),
              h("div", { className: "divide-y divide-border/60" }, ...others.map(renderRow)),
            )
          : running.length === 0
            ? h(
                "p",
                { className: "px-3 py-4 text-xs text-quiet" },
                q
                  ? "No notebooks match that filter."
                  : "No notebooks yet. Create one to launch a kernel.",
              )
            : null,
      ),
    );
  };
}

function makeNewNotebookLauncher(rt, icons) {
  const { React, magnesium } = rt;
  const { useState, useMemo } = React;
  const h = React.createElement;
  const M = magnesium.parts;
  const P = magnesium.primitives;

  const TEMPLATES = [
    {
      id: "blank",
      title: "Blank Python 3",
      desc: "Clean ipykernel session with device & wall check.",
    },
    {
      id: "champion_inspect",
      title: "Inspect Run Champion",
      desc: "Mounts a campaign frontier read-only at /workspace/repo:ro.",
    },
    {
      id: "gpu_benchmark",
      title: "GPU & Throughput Probe",
      desc: "Starter timing cell for CUDA / Metal / CPU roofline checks.",
    },
  ];

  return function NewNotebookLauncher({
    targetOptions,
    runs,
    initialMachineId,
    initialRunId,
    hasExisting,
    canExecute,
    busy,
    error,
    onCancel,
    onLaunch,
  }) {
    const initialTarget = useMemo(() => {
      if (initialMachineId) {
        const freeHit = targetOptions.find((t) => t.machineId === initialMachineId && t.available);
        if (freeHit) return freeHit;
        const hit = targetOptions.find((t) => t.machineId === initialMachineId);
        if (hit) return hit;
      }
      return (
        targetOptions.find((t) => t.available) ||
        targetOptions.find((t) => t.eligible) ||
        targetOptions[0] ||
        null
      );
    }, [targetOptions, initialMachineId]);

    const initialRun = useMemo(() => {
      if (!initialRunId) return null;
      return runs.find((r) => r.runId === initialRunId) || null;
    }, [runs, initialRunId]);

    const [template, setTemplate] = useState(initialRunId ? "champion_inspect" : "blank");
    const [title, setTitle] = useState(
      initialRun
        ? `${sanitizeSlug(initialRun.campaignName || initialRun.runId)}-inspect.ipynb`
        : initialRunId
          ? `${sanitizeSlug(initialRunId)}-inspect.ipynb`
          : "",
    );
    const [targetId, setTargetId] = useState(initialTarget?.id || "");
    const [attachedRunId, setAttachedRunId] = useState(initialRunId || "");
    const [runtimeImage, setRuntimeImage] = useState(initialRunId ? `inherit:${initialRunId}` : "");
    const [modelMountInput, setModelMountInput] = useState("");
    const [idleTimeout, setIdleTimeout] = useState("1800");
    const [allowEgress, setAllowEgress] = useState(false);

    const activeTarget = useMemo(
      () => targetOptions.find((t) => t.id === targetId) || initialTarget || null,
      [targetOptions, targetId, initialTarget],
    );

    const attachedRun = useMemo(
      () => runs.find((r) => r.runId === attachedRunId) || null,
      [runs, attachedRunId],
    );

    const inheritedRunImage =
      attachedRun?.runtimeImage || attachedRun?.config?.runtime?.image || "";

    const handleSelectTarget = (nextId) => {
      setTargetId(nextId);
      const next = targetOptions.find((t) => t.id === nextId);
      if (!next?.allowEgress) setAllowEgress(false);
    };

    const handleSubmit = () => {
      const cleanTitle = normalizeTitleToFilename(
        title.trim() ||
          (attachedRun
            ? `${sanitizeSlug(attachedRun.campaignName || attachedRun.runId)}-inspect`
            : `${template.replaceAll("_", "-")}-notebook`),
      );
      const resolvedImage = runtimeImage.startsWith("inherit:")
        ? inheritedRunImage || undefined
        : runtimeImage.trim() || undefined;
      const trimmedArtifact = modelMountInput.trim();
      const mounts = trimmedArtifact
        ? [
            {
              artifact: trimmedArtifact,
              target: `/models/${sanitizeSlug(trimmedArtifact) || "artifact"}`,
            },
          ]
        : undefined;
      onLaunch({
        title: cleanTitle,
        template,
        target: activeTarget,
        image: resolvedImage,
        idleTimeoutSec: Number(idleTimeout),
        networkMode: allowEgress && activeTarget?.allowEgress ? "egress" : "offline",
        attachRun: attachedRunId ? { runId: attachedRunId } : null,
        mounts,
      });
    };

    return h(
      "div",
      {
        "data-testid": "notebooks-launcher",
        className: "mx-auto flex w-full max-w-[780px] flex-col gap-6 px-4 py-6 md:px-6",
      },
      h(
        "div",
        { className: "flex flex-col gap-1 border-b border-border pb-4" },
        h(
          "h2",
          { className: "text-base font-semibold tracking-tight text-foreground" },
          "Launch a notebook on a target machine",
        ),
        h(
          "p",
          { className: "text-xs leading-relaxed text-soft" },
          "Pick an enrolled runner, device slice, and runtime image. Code executes inside the runner's verified wall over NATS while notebook cells and outputs persist in Control.",
        ),
      ),
      error ? h(M.Wrong, { said: error }) : null,
      h(
        "div",
        { className: "flex flex-col gap-2" },
        h("span", { className: "text-xs font-semibold text-foreground" }, "Starter template"),
        h(
          "div",
          { className: "grid grid-cols-1 gap-2 sm:grid-cols-3" },
          ...TEMPLATES.map((tpl) => {
            const picked = template === tpl.id;
            return h(
              "button",
              {
                key: tpl.id,
                type: "button",
                "aria-pressed": picked,
                onClick: () => setTemplate(tpl.id),
                className: `flex cursor-pointer flex-col gap-1 rounded-md border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  picked
                    ? "border-edge bg-chosen/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                    : "border-border bg-background hover:bg-chosen/40"
                }`,
              },
              h("span", { className: "text-xs font-semibold text-foreground" }, tpl.title),
              h("span", { className: "text-[11.5px] leading-snug text-quiet" }, tpl.desc),
            );
          }),
        ),
      ),
      h(
        "div",
        { className: "grid grid-cols-1 gap-4 sm:grid-cols-2" },
        h(
          M.Field,
          {
            label: "Notebook filename",
            help: "Stored in Control PostgreSQL and exportable as nbformat v4.5 .ipynb.",
            htmlFor: "nb-new-name",
          },
          h(M.TextInput, {
            id: "nb-new-name",
            "data-testid": "launcher-title-input",
            value: title,
            onChange: (e) => setTitle(e.target.value),
            placeholder: "roofline-check.ipynb",
            className: "max-w-none font-mono text-base sm:text-sm",
          }),
        ),
        h(
          M.Field,
          {
            label: "Target machine & devices",
            help: "Pick All GPUs on a machine, a single GPU slice, or CPU. Interactive kernels acquire a real device lease on the selected runner.",
            htmlFor: "nb-new-target",
          },
          targetOptions.length > 0
            ? h(
                M.Select,
                {
                  id: "nb-new-target",
                  "data-testid": "launcher-target-select",
                  value: activeTarget?.id || "",
                  onChange: (e) => handleSelectTarget(e.target.value),
                  className:
                    "max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs",
                },
                ...targetOptions.map((opt) =>
                  h(P.NativeSelectOption, { key: opt.id, value: opt.id }, opt.optionLabel),
                ),
              )
            : h(
                "div",
                {
                  className:
                    "rounded-md border border-dashed border-border px-3 py-2 font-mono text-xs text-quiet",
                },
                "No online notebook-capable runners enrolled yet (notebook will open in preview).",
              ),
        ),
      ),
      h(
        "div",
        { className: "grid grid-cols-1 gap-4 sm:grid-cols-2" },
        h(
          M.Field,
          {
            label: "Kernel runtime image",
            help: `Container image with python3 + ipykernel. Leave blank for runner default (${DEFAULT_NOTEBOOK_IMAGE}).`,
            htmlFor: "nb-new-image",
          },
          attachedRunId && inheritedRunImage
            ? h(
                M.Select,
                {
                  id: "nb-new-image",
                  value: runtimeImage,
                  onChange: (e) => setRuntimeImage(e.target.value),
                  className:
                    "max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs",
                },
                h(
                  P.NativeSelectOption,
                  { value: `inherit:${attachedRunId}` },
                  `Inherit from run (${inheritedRunImage})`,
                ),
                h(
                  P.NativeSelectOption,
                  { value: "" },
                  `Runner default (${DEFAULT_NOTEBOOK_IMAGE})`,
                ),
              )
            : h(M.TextInput, {
                id: "nb-new-image",
                value: runtimeImage.startsWith("inherit:") ? inheritedRunImage : runtimeImage,
                onChange: (e) => setRuntimeImage(e.target.value),
                placeholder:
                  activeTarget?.wallPlugin === "wall-host"
                    ? "Host Python (no container)"
                    : `${DEFAULT_NOTEBOOK_IMAGE} (default)`,
                className: "max-w-none font-mono text-base sm:text-xs",
              }),
        ),
        h(
          M.Field,
          {
            label: "Idle auto-shutdown",
            help: "Releases the GPU/CPU lease automatically after inactivity while preserving saved cells.",
          },
          h(M.Segmented, {
            label: "Idle auto-shutdown timeout",
            chosen: idleTimeout,
            onChoose: setIdleTimeout,
            options: [
              { value: "900", label: "15m" },
              { value: "1800", label: "30m" },
              { value: "3600", label: "60m" },
              { value: "0", label: "Manual" },
            ],
          }),
        ),
      ),
      h(
        "div",
        { className: "grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2" },
        h(
          M.Field,
          {
            label: "Attach Run frontier (:ro)",
            help: "Read-only Git mirror checkout mounted at /workspace/repo. Never touches campaign worktrees.",
            htmlFor: "nb-new-run",
          },
          h(
            M.Select,
            {
              id: "nb-new-run",
              value: attachedRunId,
              onChange: (e) => {
                const nextRun = e.target.value;
                setAttachedRunId(nextRun);
                if (nextRun) setRuntimeImage(`inherit:${nextRun}`);
                else if (runtimeImage.startsWith("inherit:")) {
                  setRuntimeImage("");
                }
              },
              className:
                "max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs",
            },
            h(P.NativeSelectOption, { value: "" }, "None"),
            ...runs.map((r) =>
              h(
                P.NativeSelectOption,
                { key: r.runId, value: r.runId },
                `${r.campaignName || r.runId} (${r.mode} · ${r.status})`,
              ),
            ),
          ),
        ),
        h(
          M.Field,
          {
            label: "Mount artifact ID (:ro, optional)",
            help: "Verified artifact or ML model ID mounted read-only under /models/<id>.",
            htmlFor: "nb-new-model",
          },
          h(M.TextInput, {
            id: "nb-new-model",
            value: modelMountInput,
            onChange: (e) => setModelMountInput(e.target.value),
            placeholder: "e.g. qwen2.5-7b",
            className: "max-w-none font-mono text-base sm:text-xs",
          }),
        ),
      ),
      activeTarget
        ? h(
            "div",
            {
              className:
                "flex flex-col gap-2.5 rounded-md border border-border bg-sidebar/50 p-3.5",
            },
            h(
              "div",
              { className: "flex flex-wrap items-center justify-between gap-2" },
              h(
                "div",
                { className: "flex min-w-0 items-center gap-2 text-xs" },
                h(icons.ShieldCheck, { className: "size-4 shrink-0 text-good" }),
                h(
                  "span",
                  { className: "font-semibold text-foreground" },
                  `${activeTarget.wallPlugin} (boundary: ${activeTarget.wallBoundary})`,
                ),
                h(
                  "span",
                  { className: "font-mono text-[11px] text-quiet" },
                  `· ${
                    activeTarget.wallPlugin === "wall-host"
                      ? "host process group"
                      : allowEgress && activeTarget.allowEgress
                        ? "SSRF-filtered egress"
                        : "--network=none"
                  }`,
                ),
              ),
              activeTarget.allowEgress
                ? h(
                    "label",
                    {
                      className: "inline-flex cursor-pointer items-center gap-2 text-xs text-soft",
                    },
                    h(P.Switch, {
                      size: "sm",
                      checked: allowEgress,
                      onCheckedChange: setAllowEgress,
                      "aria-label": "Allow outbound network egress",
                    }),
                    h("span", null, "Allow outbound egress"),
                  )
                : h(
                    "span",
                    { className: "font-mono text-[11px] text-quiet" },
                    "No egress (runner policy)",
                  ),
            ),
            allowEgress && activeTarget.allowEgress
              ? h(
                  M.Callout,
                  { tone: "needs", className: "py-2" },
                  "Outbound network egress runs through the runner's SSRF-filtered Unix-socket proxy and is recorded in ",
                  h(M.Mono, null, "thermite_audit"),
                  ".",
                )
              : null,
            activeTarget.needsUpgrade
              ? h(
                  M.Callout,
                  { tone: "needs", className: "py-2" },
                  "Runner ",
                  h(M.Mono, null, activeTarget.machineName),
                  " needs an upgrade (",
                  h(M.Mono, null, "join.sh --upgrade"),
                  ") before it can start notebook kernels.",
                )
              : null,
          )
        : null,
      h(
        "div",
        {
          className: "flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4",
        },
        hasExisting
          ? h(M.Act, { look: "plain", disabled: busy, onClick: onCancel }, "Cancel")
          : null,
        h(
          M.Act,
          {
            look: "main",
            icon: icons.Play,
            disabled: busy,
            "data-testid": "launcher-create-btn",
            onClick: handleSubmit,
          },
          busy ? "Launching…" : canExecute ? "Launch notebook" : "Create notebook",
        ),
      ),
    );
  };
}

function makeNotebooksWorkbench(rt, icons) {
  const { React, magnesium } = rt;
  const { useState, useEffect, useMemo, useCallback, useRef } = React;
  const h = React.createElement;
  const M = magnesium.parts;
  const P = magnesium.primitives;

  const NotebooksRailContent = makeNotebooksRail(rt, icons);
  const NewNotebookLauncher = makeNewNotebookLauncher(rt, icons);

  return function NotebooksWorkbench({ client, navigate, query, grant }) {
    const perms = useMemo(() => evaluateNotebookPermissions(grant), [grant]);
    const [notebooks, setNotebooks] = useState([]);
    const [machines, setMachines] = useState([]);
    const [runs, setRuns] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busyAction, setBusyAction] = useState("");
    const [activeNotebookId, setActiveNotebookId] = useState(null);
    const [launcherOpen, setLauncherOpen] = useState(false);
    const [prefill, setPrefill] = useState({ machineId: "", runId: "" });
    const [mobileRailOpen, setMobileRailOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const [inspectorTab, setInspectorTab] = useState("kernel");
    const [workspaceFiles, setWorkspaceFiles] = useState([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const [filesError, setFilesError] = useState("");
    const [vscodeOpen, setVscodeOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    const [exportJson, setExportJson] = useState("");
    const [exportLoading, setExportLoading] = useState(false);
    const [importOpen, setImportOpen] = useState(false);
    const [importTitle, setImportTitle] = useState("");
    const [importText, setImportText] = useState("");
    const [importErr, setImportErr] = useState("");
    const [kbOpen, setKbOpen] = useState(false);
    const [kbCollections, setKbCollections] = useState([]);
    const [kbCollectionId, setKbCollectionId] = useState("");
    const [kbPath, setKbPath] = useState("");
    const [kbErr, setKbErr] = useState("");
    const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
    const [confirmResetOpen, setConfirmResetOpen] = useState(false);
    const [copiedKey, setCopiedKey] = useState("");
    const [iframeNonce, setIframeNonce] = useState(0);
    const [isDark, setIsDark] = useState(readIsDarkDocument);
    const appliedQueryRef = useRef("");

    const go = useCallback(
      (hash) => {
        if (typeof navigate === "function") navigate(hash);
        else if (typeof window !== "undefined") window.location.hash = hash;
      },
      [navigate],
    );

    // Sync Light/Dark theme live with Thermite shell
    useEffect(() => {
      if (typeof document === "undefined") return undefined;
      const sync = () => setIsDark(readIsDarkDocument());
      sync();
      const obs = new MutationObserver(sync);
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
      window.addEventListener("thermite:theme-changed", sync);
      return () => {
        obs.disconnect();
        window.removeEventListener("thermite:theme-changed", sync);
      };
    }, []);

    const handleCopy = useCallback((key, text) => {
      if (!M.copyText) return;
      void M.copyText(text).then((ok) => {
        if (!ok) return;
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
      });
    }, []);

    const refreshInFlightRef = useRef(false);
    const refreshAbortRef = useRef(null);
    const sessionPollInFlightRef = useRef(false);
    const sessionPollAbortRef = useRef(null);
    const lastFocusRefreshAtRef = useRef(0);

    const refreshData = useCallback(
      async ({ silent = false } = {}) => {
        if (silent && refreshInFlightRef.current) return;
        refreshInFlightRef.current = true;
        refreshAbortRef.current?.abort();
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        refreshAbortRef.current = ac;
        const callOpts = ac ? { signal: ac.signal } : undefined;
        if (!silent) setError("");
        try {
          const [nbRes, machRes, runsRes] = await Promise.all([
            client.callPlugin("GET", "/v1/plugins/notebooks/items", undefined, callOpts),
            client.call("machines.list", {}, callOpts).catch(() => ({ machines: [] })),
            client.call("runs.list", { includeCost: false }, callOpts).catch(() => ({ runs: [] })),
          ]);
          if (ac?.signal?.aborted) return;
          const list = Array.isArray(nbRes?.notebooks) ? nbRes.notebooks : [];
          setNotebooks(list);
          setMachines(Array.isArray(machRes?.machines) ? machRes.machines : []);
          setRuns(Array.isArray(runsRes?.runs) ? runsRes.runs : []);
          setActiveNotebookId((prev) => {
            if (prev && list.some((n) => n.id === prev)) return prev;
            return list[0]?.id ?? null;
          });
        } catch (err) {
          if (ac?.signal?.aborted || err?.name === "AbortError") return;
          if (!silent) setError(errMsg(err));
        } finally {
          refreshInFlightRef.current = false;
          if (!ac?.signal?.aborted) setLoading(false);
        }
      },
      [client],
    );

    const pollActiveSessions = useCallback(async () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (sessionPollInFlightRef.current) return;
      sessionPollInFlightRef.current = true;
      sessionPollAbortRef.current?.abort();
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      sessionPollAbortRef.current = ac;
      try {
        const res = await client.callPlugin(
          "GET",
          "/v1/plugins/notebooks/sessions",
          { activeOnly: true },
          ac ? { signal: ac.signal } : undefined,
        );
        if (ac?.signal?.aborted) return;
        const activeList = Array.isArray(res?.sessions) ? res.sessions : [];
        const byNotebook = new Map();
        for (const sess of activeList) {
          if (
            sess?.notebookId &&
            isActiveSessionState(sess.state) &&
            !byNotebook.has(sess.notebookId)
          ) {
            byNotebook.set(sess.notebookId, sess);
          }
        }
        setNotebooks((prev) => {
          let changed = false;
          const next = prev.map((nb) => {
            const nextSession = byNotebook.get(nb.id) ?? null;
            const prevSession = nb.activeSession ?? null;
            const same =
              prevSession === nextSession ||
              (prevSession &&
                nextSession &&
                prevSession.sessionId === nextSession.sessionId &&
                prevSession.state === nextSession.state &&
                prevSession.lastActivityAt === nextSession.lastActivityAt &&
                prevSession.connections === nextSession.connections &&
                prevSession.telemetry?.at === nextSession.telemetry?.at);
            if (same) return nb;
            changed = true;
            return { ...nb, activeSession: nextSession };
          });
          return changed ? next : prev;
        });
      } catch {
        // Ignore transient or aborted active-session poll errors.
      } finally {
        sessionPollInFlightRef.current = false;
      }
    }, [client]);

    useEffect(() => {
      void refreshData();
      return () => {
        refreshAbortRef.current?.abort();
        sessionPollAbortRef.current?.abort();
      };
    }, [refreshData]);

    // Deep-link handling (`?run=...&machine=...&new=1` or `?notebook=<id>`)
    useEffect(() => {
      const qKey = query || (typeof window !== "undefined" ? window.location.hash : "");
      if (appliedQueryRef.current === qKey) return;
      const parsed = readQueryParams(query);
      appliedQueryRef.current = qKey;
      if (parsed.notebook) {
        setActiveNotebookId(parsed.notebook);
        setLauncherOpen(false);
        return;
      }
      if ((parsed.isNew || parsed.run || parsed.machine) && perms.canWrite) {
        setPrefill({ machineId: parsed.machine, runId: parsed.run });
        setLauncherOpen(true);
      }
    }, [query, perms.canWrite]);

    const hasActiveKernel = useMemo(
      () => notebooks.some((n) => n.activeSession && isActiveSessionState(n.activeSession.state)),
      [notebooks],
    );

    // Zero idle timers when 0 kernels are active; poll ONLY lightweight active sessions every 5s strictly when visible
    useEffect(() => {
      if (!hasActiveKernel) return undefined;
      const timer = window.setInterval(() => {
        if (typeof document === "undefined" || document.visibilityState === "visible") {
          void pollActiveSessions();
        }
      }, KERNEL_POLL_MS);
      return () => {
        window.clearInterval(timer);
        sessionPollAbortRef.current?.abort();
      };
    }, [hasActiveKernel, pollActiveSessions]);

    // Re-sync notebook revisions and live GPU availability on tab focus/visibility with a 2s coalescing cooldown
    useEffect(() => {
      if (typeof window === "undefined") return undefined;
      const triggerCoalescedRefresh = () => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        const nowMs = Date.now();
        if (nowMs - lastFocusRefreshAtRef.current < FOCUS_REFRESH_COOLDOWN_MS) return;
        lastFocusRefreshAtRef.current = nowMs;
        void refreshData({ silent: true });
      };
      window.addEventListener("focus", triggerCoalescedRefresh);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", triggerCoalescedRefresh);
      }
      return () => {
        window.removeEventListener("focus", triggerCoalescedRefresh);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", triggerCoalescedRefresh);
        }
      };
    }, [refreshData]);

    const activeNotebook = useMemo(
      () => notebooks.find((n) => n.id === activeNotebookId) || notebooks[0] || null,
      [notebooks, activeNotebookId],
    );

    const activeSession = activeNotebook?.activeSession || null;
    const launcherTargetOptions = useMemo(() => buildTargetOptions(machines), [machines]);
    const targetOptions = useMemo(
      () => buildTargetOptions(machines, activeSession),
      [machines, activeSession],
    );
    const kernelState = activeSession?.state || "stopped";
    const statusMeta = activeNotebook
      ? kernelStatusMeta(kernelState)
      : { tone: "none", label: "New" };

    const activeTarget = useMemo(() => {
      const spec = activeSession
        ? {
            machineId: activeSession.machineId,
            deviceIds: activeSession.deviceIds,
            milliShare: activeSession.milliShare,
          }
        : activeNotebook?.defaultTarget;
      return resolveTargetOption(targetOptions, spec);
    }, [targetOptions, activeSession, activeNotebook]);

    const firstFreeTarget = useMemo(
      () =>
        targetOptions.find((o) => o.available && o.gpuMilliShare > 0) ||
        targetOptions.find((o) => o.available) ||
        null,
      [targetOptions],
    );
    const targetIsBusyStopped =
      !activeSession && Boolean(activeTarget?.eligible) && activeTarget?.available === false;

    const attachedRunId =
      activeSession?.attachRunId || activeNotebook?.defaultTarget?.attachRun?.runId || "";
    const attachedRun = useMemo(
      () => runs.find((r) => r.runId === attachedRunId) || null,
      [runs, attachedRunId],
    );

    const activeMounts = useMemo(() => {
      const raw =
        (Array.isArray(activeSession?.mounts) && activeSession.mounts.length > 0
          ? activeSession.mounts
          : activeNotebook?.defaultTarget?.mounts) || [];
      return raw;
    }, [activeSession, activeNotebook]);

    const jupyterApiOrigin =
      typeof window !== "undefined" && window.location?.origin
        ? `${window.location.origin}/v1/plugins/notebooks/jupyter-api`
        : "/v1/plugins/notebooks/jupyter-api";

    const kernelspecId = resolveDisplayKernelSpec(
      activeSession?.kernelSpec,
      activeTarget?.kernelspecId,
      activeSession?.machineId || activeNotebook?.defaultTarget?.machineId,
      activeSession?.deviceIds || activeNotebook?.defaultTarget?.deviceIds,
    );

    // Load workspace files on-demand when opening Files tab in BesidePanel
    const loadWorkspaceFiles = useCallback(async () => {
      if (!activeSession?.sessionId || !isActiveSessionState(activeSession.state)) {
        setWorkspaceFiles([]);
        setFilesError("");
        return;
      }
      setFilesLoading(true);
      setFilesError("");
      try {
        const res = await client.callPlugin(
          "GET",
          `/v1/plugins/notebooks/sessions/${encodeURIComponent(activeSession.sessionId)}/files`,
        );
        setWorkspaceFiles(Array.isArray(res?.files) ? res.files : []);
      } catch (err) {
        setFilesError(errMsg(err));
      } finally {
        setFilesLoading(false);
      }
    }, [client, activeSession]);

    useEffect(() => {
      if (inspectorOpen && inspectorTab === "files") {
        void loadWorkspaceFiles();
      }
    }, [inspectorOpen, inspectorTab, loadWorkspaceFiles]);

    // Actions
    const handleLaunchNotebook = async (draft) => {
      setBusyAction("create");
      setError("");
      try {
        const targetDeviceIds = draft.target?.deviceIds?.length
          ? draft.target.deviceIds
          : draft.target?.deviceId
            ? [draft.target.deviceId]
            : undefined;
        const defaultTarget = {
          ...(draft.target ? { machineId: draft.target.machineId } : {}),
          ...(targetDeviceIds ? { deviceIds: targetDeviceIds } : {}),
          ...(draft.target ? { gpuMilliShare: draft.target.gpuMilliShare } : {}),
          ...(draft.target?.kernelspecId ? { kernelSpec: draft.target.kernelspecId } : {}),
          ...(draft.image ? { image: draft.image } : {}),
          networkMode: draft.networkMode,
          workspaceMode: "persistent",
          idleTimeoutSec: draft.idleTimeoutSec,
          ...(draft.attachRun ? { attachRun: draft.attachRun } : {}),
          ...(draft.mounts ? { mounts: draft.mounts } : {}),
        };
        const created = await client.callPlugin("POST", "/v1/plugins/notebooks/items", {
          title: draft.title,
          template: draft.template,
          scope: draft.attachRun ? "run" : "workspace",
          ...(draft.attachRun ? { scopeId: draft.attachRun.runId } : {}),
          defaultTarget,
        });
        const nb = created?.notebook;
        if (!nb?.id) throw new Error("Notebook creation returned empty record.");

        let startNotice = `Created ${normalizeTitleToFilename(nb.title)}.`;
        if (perms.canExecute && draft.target?.eligible) {
          try {
            await client.callPlugin(
              "POST",
              `/v1/plugins/notebooks/items/${encodeURIComponent(nb.id)}/kernel/start`,
              {
                machineId: draft.target.machineId,
                ...(targetDeviceIds ? { deviceIds: targetDeviceIds } : {}),
                gpuMilliShare: draft.target.gpuMilliShare,
                ...(draft.target.kernelspecId ? { kernelSpec: draft.target.kernelspecId } : {}),
                ...(draft.image ? { image: draft.image } : {}),
                networkMode: draft.networkMode,
                workspaceMode: "persistent",
                idleTimeoutSec: draft.idleTimeoutSec,
                ...(draft.attachRun ? { attachRun: draft.attachRun } : {}),
                ...(draft.mounts ? { mounts: draft.mounts } : {}),
                clientKind: "web",
              },
            );
            startNotice = `Kernel started on ${draft.target.shortTarget}.`;
          } catch (startErr) {
            setError(`Notebook saved, but kernel start failed: ${errMsg(startErr)}`);
          }
        }
        setActiveNotebookId(nb.id);
        setLauncherOpen(false);
        setNotice(startNotice);
        setIframeNonce((n) => n + 1);
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleStartKernel = async (overrideTarget) => {
      if (!activeNotebook || !perms.canExecute) return;
      const target = overrideTarget || activeTarget;
      const targetDeviceIds = target?.deviceIds?.length
        ? target.deviceIds
        : target?.deviceId
          ? [target.deviceId]
          : undefined;
      const savedImg = activeNotebook.defaultTarget?.image;
      const effectiveImg = savedImg && savedImg !== target?.wallDefaultImage ? savedImg : undefined;
      setBusyAction("start");
      setError("");
      try {
        const payload = {
          ...(target ? { machineId: target.machineId } : {}),
          ...(targetDeviceIds ? { deviceIds: targetDeviceIds } : {}),
          ...(target ? { gpuMilliShare: target.gpuMilliShare } : {}),
          ...(target?.kernelspecId ? { kernelSpec: target.kernelspecId } : {}),
          ...(effectiveImg ? { image: effectiveImg } : {}),
          networkMode: activeNotebook.defaultTarget?.networkMode || "offline",
          workspaceMode: activeNotebook.defaultTarget?.workspaceMode || "persistent",
          ...(activeNotebook.defaultTarget?.idleTimeoutSec !== undefined
            ? { idleTimeoutSec: activeNotebook.defaultTarget.idleTimeoutSec }
            : {}),
          ...(activeNotebook.defaultTarget?.attachRun
            ? { attachRun: activeNotebook.defaultTarget.attachRun }
            : {}),
          ...(activeNotebook.defaultTarget?.mounts?.length
            ? { mounts: activeNotebook.defaultTarget.mounts }
            : {}),
          clientKind: "web",
        };
        await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}/kernel/start`,
          payload,
        );
        setNotice(target ? `Kernel ready on ${target.shortTarget}.` : "Kernel started.");
        setIframeNonce((n) => n + 1);
        await refreshData({ silent: true });
        return true;
      } catch (err) {
        setError(errMsg(err));
        // Refresh silently so React picks up any updated revision/target/telemetry after failure.
        await refreshData({ silent: true });
        return false;
      } finally {
        setBusyAction("");
      }
    };

    const handleSwitchTarget = async (nextTargetId) => {
      if (!activeNotebook || !perms.canWrite) return;
      const next = targetOptions.find((t) => t.id === nextTargetId);
      if (!next) return;
      setBusyAction("switch");
      setError("");
      setNotice("");
      try {
        if (perms.canExecute) {
          // Stop any live session for this notebook — including one Notebook 7 may have
          // auto-started inside the iframe since our last poll — so retargeting never collides
          // with this notebook's own GPU lease.
          const sessionsToStop = new Set();
          if (activeSession?.sessionId && isActiveSessionState(activeSession.state)) {
            sessionsToStop.add(activeSession.sessionId);
          } else {
            const liveRes = await client
              .callPlugin(
                "GET",
                `/v1/plugins/notebooks/sessions?notebookId=${encodeURIComponent(activeNotebook.id)}&activeOnly=true`,
              )
              .catch(() => null);
            for (const s of Array.isArray(liveRes?.sessions) ? liveRes.sessions : []) {
              if (s?.sessionId && isActiveSessionState(s.state)) {
                sessionsToStop.add(s.sessionId);
              }
            }
          }
          for (const sid of sessionsToStop) {
            await client.callPlugin(
              "POST",
              `/v1/plugins/notebooks/sessions/${encodeURIComponent(sid)}/stop`,
              { reason: "retarget" },
            );
          }
        }
        const prevDefaultTarget = { ...(activeNotebook.defaultTarget || {}) };
        if (prevDefaultTarget.image && prevDefaultTarget.image === next.wallDefaultImage) {
          delete prevDefaultTarget.image;
        }
        const nextDeviceIds = next.deviceIds?.length ? next.deviceIds : [next.deviceId];
        const nextDefaultTarget = {
          ...prevDefaultTarget,
          machineId: next.machineId,
          deviceIds: nextDeviceIds,
          gpuMilliShare: next.gpuMilliShare,
          kernelSpec: next.kernelspecId,
        };
        // Omit expectedRevision for metadata-only defaultTarget switches so background Notebook 7
        // autosaves never trigger spurious revision conflicts; doc cells remain untouched.
        const savedRes = await client.callPlugin(
          "PATCH",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}`,
          { defaultTarget: nextDefaultTarget },
        );
        if (savedRes?.notebook) {
          setNotebooks((prev) =>
            prev.map((nb) =>
              nb.id === activeNotebook.id
                ? {
                    ...nb,
                    revision: savedRes.notebook.revision ?? nb.revision,
                    defaultTarget: savedRes.notebook.defaultTarget ?? nextDefaultTarget,
                    updatedAt: savedRes.notebook.updatedAt ?? nb.updatedAt,
                    activeSession: null,
                  }
                : nb,
            ),
          );
        }
        if (perms.canExecute && next.eligible && next.available) {
          const startedOk = await handleStartKernel(next);
          if (!startedOk) {
            setIframeNonce((n) => n + 1);
          }
        } else {
          setNotice(
            next.eligible && !next.available
              ? `Default target updated to ${next.shortTarget} (currently busy — click Start kernel once free).`
              : `Default target updated to ${next.shortTarget}.`,
          );
          setIframeNonce((n) => n + 1);
          await refreshData({ silent: true });
        }
      } catch (err) {
        setError(errMsg(err));
        await refreshData({ silent: true });
      } finally {
        setBusyAction("");
      }
    };

    const handleInterrupt = async () => {
      if (!activeSession?.sessionId || !perms.canExecute) return;
      setBusyAction("interrupt");
      setError("");
      try {
        await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/sessions/${encodeURIComponent(activeSession.sessionId)}/interrupt`,
          {},
        );
        setNotice("Interrupt signal sent to kernel over NATS control channel.");
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleRestart = async () => {
      if (!activeSession?.sessionId || !perms.canExecute) return;
      setBusyAction("restart");
      setError("");
      try {
        await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/sessions/${encodeURIComponent(activeSession.sessionId)}/restart`,
          {},
        );
        setNotice("Kernel restarted — Python memory cleared; /workspace preserved.");
        setIframeNonce((n) => n + 1);
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleShutdown = async () => {
      if (!activeSession?.sessionId || !perms.canExecute) return;
      setBusyAction("stop");
      setError("");
      try {
        await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/sessions/${encodeURIComponent(activeSession.sessionId)}/stop`,
          { reason: "user_stop" },
        );
        setNotice("Kernel shut down and device lease released.");
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleResetWorkspace = async () => {
      if (!activeNotebook || !perms.canExecute) return;
      setBusyAction("reset");
      setError("");
      try {
        const res = await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}/reset-workspace`,
          {},
        );
        setNotice(
          res?.queued
            ? `Workspace reset queued for ${res.workspaceVolume} (will clean when runner reconnects).`
            : `Reset persistent workspace ${res?.workspaceVolume || "/workspace"} cleanly.`,
        );
        setIframeNonce((n) => n + 1);
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleDeleteNotebook = async () => {
      if (!activeNotebook || !perms.canWrite) return;
      setBusyAction("delete");
      setError("");
      try {
        const deletedName = normalizeTitleToFilename(activeNotebook.title);
        await client.callPlugin(
          "DELETE",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}`,
        );
        setNotice(`Deleted ${deletedName} and released any active kernel lease.`);
        setActiveNotebookId(null);
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const handleToggleTrustHtml = async (nextTrusted) => {
      if (!activeNotebook || !perms.canExecute) return;
      setBusyAction("trust");
      setError("");
      try {
        await client.callPlugin(
          "PATCH",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}`,
          {
            trustHtml: Boolean(nextTrusted),
          },
        );
        setNotice(
          nextTrusted
            ? "Notebook HTML outputs marked Trusted."
            : "Notebook HTML outputs reset to DOMPurify sanitized (untrusted).",
        );
        await refreshData({ silent: true });
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const openExportDialog = async () => {
      if (!activeNotebook) return;
      setExportOpen(true);
      setExportLoading(true);
      setExportJson("");
      try {
        const res = await client.callPlugin(
          "GET",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}`,
        );
        setExportJson(JSON.stringify(res?.notebook?.doc || {}, null, 2));
      } catch (err) {
        setExportJson(`// Failed to load notebook JSON: ${errMsg(err)}`);
      } finally {
        setExportLoading(false);
      }
    };

    const handleImportSubmit = async () => {
      setImportErr("");
      let parsed;
      try {
        parsed = JSON.parse(importText);
      } catch {
        setImportErr("Invalid JSON syntax. Provide a valid nbformat v4 .ipynb JSON file.");
        return;
      }
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cells)) {
        setImportErr("Provide valid nbformat v4 JSON containing a cells array.");
        return;
      }
      setBusyAction("import");
      try {
        const res = await client.callPlugin("POST", "/v1/plugins/notebooks/import", {
          title: normalizeTitleToFilename(importTitle.trim() || "imported-notebook"),
          ipynb: parsed,
        });
        const nb = res?.notebook;
        setImportOpen(false);
        setImportTitle("");
        setImportText("");
        if (nb?.id) {
          setActiveNotebookId(nb.id);
          setLauncherOpen(false);
        }
        setNotice(
          `Imported ${normalizeTitleToFilename(nb?.title || "notebook")} (HTML untrusted).`,
        );
        await refreshData({ silent: true });
      } catch (err) {
        setImportErr(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    const openKbDialog = async () => {
      if (!activeNotebook) return;
      setKbErr("");
      setKbPath(`notebooks/${sanitizeSlug(activeNotebook.title || activeNotebook.id)}.md`);
      setKbOpen(true);
      try {
        const res = await client.call("kb.collections_list", {});
        const cols = Array.isArray(res?.collections) ? res.collections : [];
        setKbCollections(cols);
        if (cols[0]?.collectionId) setKbCollectionId(cols[0].collectionId);
      } catch (err) {
        setKbErr(errMsg(err));
      }
    };

    const handleSnapshotKb = async () => {
      if (!activeNotebook || !kbCollectionId) {
        setKbErr("Select a Knowledge collection.");
        return;
      }
      setBusyAction("kb");
      setKbErr("");
      try {
        const res = await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}/snapshot-kb`,
          {
            collectionId: kbCollectionId,
            ...(kbPath.trim() ? { path: kbPath.trim() } : {}),
            includeOutputs: true,
          },
        );
        setKbOpen(false);
        setNotice(`Saved snapshot to Knowledge (${res?.path || res?.itemId}).`);
      } catch (err) {
        setKbErr(errMsg(err));
      } finally {
        setBusyAction("");
      }
    };

    // Overflow menu capped strictly at <= 7 items (destructive Delete last)
    const overflowLines = useMemo(() => {
      if (!activeNotebook) return [];
      const lines = [];
      if (perms.canExecute && activeSession && isActiveSessionState(activeSession.state)) {
        lines.push({
          label: "Restart kernel",
          icon: icons.RotateCw,
          onChoose: () => void handleRestart(),
        });
        lines.push({
          label: "Shutdown kernel",
          icon: icons.Power,
          onChoose: () => void handleShutdown(),
        });
      }
      lines.push({
        label: "Export .ipynb",
        icon: icons.Download,
        onChoose: () => void openExportDialog(),
      });
      if (perms.canWrite) {
        lines.push({
          label: "Import .ipynb",
          icon: icons.Upload,
          onChoose: () => {
            setImportErr("");
            setImportOpen(true);
          },
        });
        lines.push({
          label: "Save to Knowledge",
          icon: icons.BookOpen,
          onChoose: () => void openKbDialog(),
        });
      }
      if (perms.canExecute) {
        lines.push({
          label: "Reset workspace",
          icon: icons.RefreshCw,
          onChoose: () => setConfirmResetOpen(true),
        });
      }
      if (perms.canWrite) {
        lines.push({
          label: "Delete notebook",
          icon: icons.Trash2,
          red: true,
          onChoose: () => setConfirmDeleteOpen(true),
        });
      }
      return lines;
    }, [activeNotebook, activeSession, perms]);

    const vramUsedGiB =
      Number.isFinite(Number(activeSession?.telemetry?.vramUsedBytes)) &&
      Number(activeSession.telemetry.vramUsedBytes) > 0
        ? Number(activeSession.telemetry.vramUsedBytes) / (1024 * 1024 * 1024)
        : 0;
    const vramTotalGiB =
      Number.isFinite(Number(activeSession?.telemetry?.vramTotalBytes)) &&
      Number(activeSession.telemetry.vramTotalBytes) > 0
        ? Number(activeSession.telemetry.vramTotalBytes) / (1024 * 1024 * 1024)
        : activeTarget?.vramTotalGiB || 0;
    const idleSec = activeSession?.telemetry?.idleSec ?? 0;
    const idleTimeoutSec =
      activeSession?.idleTimeoutSec ?? activeNotebook?.defaultTarget?.idleTimeoutSec ?? 1800;
    const effectiveWall = activeSession?.wallId || activeTarget?.wallPlugin || "wall-container";
    const effectiveNetworkMode =
      activeSession?.networkMode || activeNotebook?.defaultTarget?.networkMode || "offline";
    const effectiveImage =
      activeSession?.image ||
      (activeNotebook?.defaultTarget?.image &&
      activeNotebook.defaultTarget.image !== activeTarget?.wallDefaultImage
        ? activeNotebook.defaultTarget.image
        : "") ||
      (effectiveWall === "wall-host" ? "Host Python" : DEFAULT_NOTEBOOK_IMAGE);
    const effectiveMachineId =
      activeSession?.machineId ||
      activeTarget?.machineId ||
      activeNotebook?.defaultTarget?.machineId ||
      "";
    const effectiveMachineName = activeTarget?.machineName || effectiveMachineId || "preview";
    const effectiveDeviceIds = (Array.isArray(activeSession?.deviceIds) &&
    activeSession.deviceIds.length > 0
      ? activeSession.deviceIds
      : null) ||
      (Array.isArray(activeTarget?.deviceIds) && activeTarget.deviceIds.length > 0
        ? activeTarget.deviceIds
        : null) ||
      (Array.isArray(activeNotebook?.defaultTarget?.deviceIds) &&
      activeNotebook.defaultTarget.deviceIds.length > 0
        ? activeNotebook.defaultTarget.deviceIds
        : null) || ["cpu:0"];
    const effectiveDeviceId = effectiveDeviceIds.join(", ");
    const effectiveShareLabel =
      activeSession?.milliShare > 0
        ? effectiveDeviceIds.length > 1
          ? `All ${effectiveDeviceIds.length} GPUs (${(activeSession.milliShare / 1000).toFixed(1)})`
          : `${(activeSession.milliShare / 1000).toFixed(1)} GPU`
        : activeTarget?.shareLabel || "CPU";

    const showLauncher = launcherOpen || (!loading && !activeNotebook && perms.canWrite);

    const inspectorPanel = activeNotebook
      ? h(
          M.BesidePanel,
          {
            open: inspectorOpen && !showLauncher,
            label: "Kernel and workspace inspector",
            description: "Inspect target machine kernel proof, attachments, files, and VS Code API",
            storageKey: "notebooks-inspector",
            defaultWidth: "360px",
            minWidth: 300,
            maxWidth: 480,
            onClose: () => setInspectorOpen(false),
          },
          h(
            "div",
            {
              className:
                "flex h-[52px] flex-none items-center justify-between gap-2 border-b border-border px-4",
            },
            h(
              "div",
              { className: "flex min-w-0 items-center gap-2" },
              h(
                "span",
                { className: "truncate text-sm font-semibold text-foreground" },
                "Kernel & workspace",
              ),
              h(M.Status, { tone: statusMeta.tone, className: "text-xs" }, statusMeta.label),
            ),
            h(
              P.Button,
              {
                type: "button",
                size: "icon-xs",
                variant: "ghost",
                "aria-label": "Close kernel inspector",
                onClick: () => setInspectorOpen(false),
              },
              h(icons.X, { className: "size-3.5" }),
            ),
          ),
          h(
            "div",
            { className: "border-b border-border px-4" },
            h(M.Tabs, {
              bare: true,
              label: "Kernel inspector sections",
              chosen: inspectorTab,
              onChoose: (id) => setInspectorTab(id),
              tabs: [
                { id: "kernel", label: "Kernel" },
                {
                  id: "attachments",
                  label: "Attachments",
                  count: (attachedRunId ? 1 : 0) + activeMounts.length,
                },
                { id: "files", label: "Files", count: workspaceFiles.length || undefined },
                { id: "api", label: "VS Code" },
              ],
            }),
          ),
          h(
            "div",
            { className: "min-h-0 flex-1 overflow-y-auto p-4 text-xs" },
            inspectorTab === "kernel"
              ? h(
                  "div",
                  {
                    className:
                      "flex flex-col gap-5 [&>dl]:grid-cols-[minmax(0,6.25rem)_minmax(0,1fr)] [&>dl]:sm:grid-cols-[minmax(0,6.75rem)_minmax(0,1fr)]",
                  },
                  h(M.Facts, {
                    facts: [
                      {
                        label: "Machine",
                        value: effectiveMachineId
                          ? h(
                              M.TextLink,
                              {
                                href: `#/compute/${encodeURIComponent(effectiveMachineId)}`,
                                onClick: (e) => {
                                  e.preventDefault();
                                  go(`#/compute/${encodeURIComponent(effectiveMachineId)}`);
                                },
                                className: "font-mono text-xs",
                              },
                              effectiveMachineName,
                            )
                          : h("span", { className: "font-mono text-quiet" }, "Not assigned"),
                      },
                      {
                        label: "Device lease",
                        value: h(
                          "div",
                          { className: "flex flex-col gap-0.5 font-mono text-[11px]" },
                          h(
                            "span",
                            { className: "text-foreground" },
                            `${effectiveDeviceId} · ${effectiveShareLabel}`,
                          ),
                          activeTarget?.deviceLabel
                            ? h("span", { className: "text-quiet" }, activeTarget.deviceLabel)
                            : null,
                        ),
                      },
                      {
                        label: "Wall proof",
                        value: h(
                          "div",
                          { className: "flex min-w-0 flex-col gap-0.5" },
                          h(
                            M.Status,
                            {
                              tone: effectiveWall === "wall-container" ? "good" : "needs",
                              className: "font-mono text-xs",
                            },
                            effectiveWall,
                          ),
                          h(
                            "span",
                            { className: "break-all font-mono text-[11px] text-quiet" },
                            activeSession?.wallProofDigest
                              ? `proof ${activeSession.wallProofDigest.slice(0, 16)}…`
                              : `boundary=${effectiveWall === "wall-host" ? "app" : "container"}`,
                          ),
                        ),
                      },
                      {
                        label: "Network",
                        value: h(
                          "span",
                          { className: "font-mono text-[11px] text-foreground" },
                          effectiveNetworkMode === "egress"
                            ? "Opt-in SSRF-filtered egress"
                            : "No egress (--network=none)",
                        ),
                      },
                      {
                        label: "Runtime",
                        value: h(
                          "div",
                          { className: "flex flex-col gap-0.5 font-mono text-[11px]" },
                          h("span", { className: "break-all text-foreground" }, effectiveImage),
                          activeSession?.imageDigest
                            ? h(
                                "span",
                                { className: "break-all text-quiet" },
                                activeSession.imageDigest,
                              )
                            : null,
                        ),
                      },
                      {
                        label: "NATS session",
                        value: h(
                          "span",
                          { className: "break-all font-mono text-[11px] text-foreground" },
                          activeSession && effectiveMachineId
                            ? `t.machine.${effectiveMachineId}.nb.${activeSession.sessionId}.out`
                            : "— (stopped)",
                        ),
                      },
                      {
                        label: "Client & WS",
                        value: h(
                          "div",
                          { className: "flex flex-col gap-0.5 font-mono text-[11px]" },
                          h(
                            "span",
                            { className: "text-foreground" },
                            formatClientKind(activeSession?.clientKind),
                          ),
                          h(
                            "span",
                            { className: "break-all text-quiet" },
                            "v1.kernel.websocket.jupyter.org",
                          ),
                        ),
                      },
                      {
                        label: "Idle reaper",
                        value: h(
                          "span",
                          { className: "font-mono text-[11px] text-foreground tabular-nums" },
                          `${
                            activeSession && isActiveSessionState(activeSession.state)
                              ? formatIdleDuration(idleSec)
                              : "stopped"
                          } / ${formatIdleLimit(idleTimeoutSec)}`,
                        ),
                      },
                    ],
                  }),
                  vramTotalGiB > 0
                    ? h(
                        "div",
                        { className: "flex flex-col gap-2.5 border-t border-border pt-4" },
                        h(
                          "span",
                          { className: "font-semibold text-foreground" },
                          "Live device telemetry",
                        ),
                        h(
                          "div",
                          { className: "flex items-center justify-between gap-3" },
                          h("span", { className: "text-quiet" }, "VRAM"),
                          h(M.UtilBar, {
                            pct: Math.min(100, Math.round((vramUsedGiB / vramTotalGiB) * 100)),
                            label: `${vramUsedGiB.toFixed(1)}/${vramTotalGiB.toFixed(0)} GiB`,
                            tone: vramUsedGiB / vramTotalGiB > 0.85 ? "needs" : "working",
                            widthClass: "w-24",
                          }),
                        ),
                        Number.isFinite(Number(activeSession?.telemetry?.rssBytes))
                          ? h(
                              "div",
                              { className: "flex items-center justify-between gap-3" },
                              h("span", { className: "text-quiet" }, "Kernel RSS"),
                              h(
                                "span",
                                { className: "font-mono text-soft tabular-nums" },
                                formatBytes(activeSession.telemetry.rssBytes),
                              ),
                            )
                          : null,
                      )
                    : null,
                  h(
                    "div",
                    { className: "flex flex-col gap-2 border-t border-border pt-4" },
                    h("span", { className: "font-semibold text-foreground" }, "Output HTML trust"),
                    h(
                      "label",
                      {
                        className:
                          "inline-flex cursor-pointer items-center gap-2 text-xs text-soft",
                      },
                      h(P.Switch, {
                        size: "sm",
                        disabled: !perms.canExecute || Boolean(busyAction),
                        checked: Boolean(activeNotebook.htmlTrusted),
                        onCheckedChange: (v) => void handleToggleTrustHtml(v),
                        "aria-label": "Trust HTML outputs in this notebook",
                      }),
                      h(
                        "span",
                        null,
                        activeNotebook.htmlTrusted
                          ? "Trusted (rich HTML/widgets enabled)"
                          : "Not Trusted (DOMPurify sanitized)",
                      ),
                    ),
                  ),
                  perms.canExecute
                    ? h(
                        "div",
                        { className: "flex flex-col gap-2 border-t border-border pt-4" },
                        h(
                          "span",
                          { className: "font-semibold text-foreground" },
                          "Kernel lifecycle",
                        ),
                        h(
                          "div",
                          { className: "flex flex-wrap gap-1.5" },
                          kernelState === "busy"
                            ? h(
                                M.Act,
                                {
                                  look: "red",
                                  icon: icons.Square,
                                  disabled: Boolean(busyAction),
                                  onClick: () => void handleInterrupt(),
                                  className: "h-7.5 px-2.5 text-xs",
                                },
                                "Interrupt",
                              )
                            : null,
                          activeSession && isActiveSessionState(activeSession.state)
                            ? h(
                                React.Fragment,
                                null,
                                h(
                                  M.Act,
                                  {
                                    look: "plain",
                                    icon: icons.RotateCw,
                                    disabled: Boolean(busyAction),
                                    onClick: () => void handleRestart(),
                                    className: "h-7.5 px-2.5 text-xs",
                                  },
                                  "Restart",
                                ),
                                h(
                                  M.Act,
                                  {
                                    look: "plain",
                                    icon: icons.Power,
                                    disabled: Boolean(busyAction),
                                    onClick: () => void handleShutdown(),
                                    className: "h-7.5 px-2.5 text-xs",
                                  },
                                  "Shutdown",
                                ),
                              )
                            : h(
                                M.Act,
                                {
                                  look: "plain",
                                  icon: icons.Play,
                                  disabled: Boolean(busyAction),
                                  onClick: () => void handleStartKernel(),
                                  className: "h-7.5 px-2.5 text-xs",
                                },
                                "Start kernel",
                              ),
                          h(
                            M.Act,
                            {
                              look: "plain",
                              icon: icons.RefreshCw,
                              disabled: Boolean(busyAction),
                              onClick: () => setConfirmResetOpen(true),
                              className: "h-7.5 px-2.5 text-xs",
                            },
                            "Reset workspace",
                          ),
                        ),
                      )
                    : null,
                )
              : null,
            inspectorTab === "attachments"
              ? h(
                  "div",
                  { className: "flex flex-col gap-4" },
                  h(
                    "div",
                    { className: "flex flex-col gap-2" },
                    h(
                      "span",
                      { className: "font-semibold text-foreground" },
                      "Run frontier checkout",
                    ),
                    attachedRunId
                      ? h(
                          "div",
                          {
                            className:
                              "flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3",
                          },
                          h(
                            "div",
                            { className: "flex items-center justify-between gap-2" },
                            h(
                              "span",
                              { className: "font-mono font-semibold text-foreground" },
                              attachedRun?.campaignName || attachedRunId,
                            ),
                            h(
                              P.Badge,
                              { variant: "outline", className: "font-mono text-[10px] text-quiet" },
                              ":ro",
                            ),
                          ),
                          h(
                            "div",
                            { className: "font-mono text-[11px] text-soft" },
                            `Mounted at /workspace/repo (${activeSession?.attachCommitRef || "champion"})`,
                          ),
                          h(
                            "div",
                            { className: "pt-1" },
                            h(
                              M.TextLink,
                              {
                                href: `#/runs/${encodeURIComponent(attachedRunId)}`,
                                onClick: (e) => {
                                  e.preventDefault();
                                  go(`#/runs/${encodeURIComponent(attachedRunId)}`);
                                },
                                className: "inline-flex items-center gap-1 text-xs",
                              },
                              "Open Run workspace",
                              h(icons.ExternalLink, { className: "size-3" }),
                            ),
                          ),
                        )
                      : h(
                          "p",
                          { className: "text-quiet" },
                          "No run repository attached to this notebook.",
                        ),
                  ),
                  h(
                    "div",
                    { className: "flex flex-col gap-2 border-t border-border pt-4" },
                    h(
                      "span",
                      { className: "font-semibold text-foreground" },
                      "Mounted artifacts & models",
                    ),
                    activeMounts.length > 0
                      ? h(
                          "div",
                          { className: "flex flex-col gap-2" },
                          ...activeMounts.map((mnt, idx) =>
                            h(
                              "div",
                              {
                                key: `${mnt.artifact || idx}`,
                                className:
                                  "flex flex-col gap-1 rounded-md border border-border bg-sidebar/50 p-3",
                              },
                              h(
                                "div",
                                { className: "flex items-center justify-between gap-2" },
                                h(
                                  "span",
                                  { className: "font-mono font-semibold text-foreground" },
                                  String(mnt.target || mnt.artifact || "/models"),
                                ),
                                h(
                                  P.Badge,
                                  {
                                    variant: "outline",
                                    className: "font-mono text-[10px] text-quiet",
                                  },
                                  ":ro",
                                ),
                              ),
                              h(
                                "span",
                                { className: "font-mono text-[11px] text-quiet" },
                                `${String(mnt.artifact || "artifact")}${mnt.digest ? ` · ${String(mnt.digest).slice(0, 16)}…` : ""}`,
                              ),
                            ),
                          ),
                        )
                      : h("p", { className: "text-quiet" }, "No model artifacts mounted."),
                  ),
                  perms.canWrite
                    ? h(
                        "div",
                        { className: "flex flex-col gap-2 border-t border-border pt-4" },
                        h(
                          "span",
                          { className: "font-semibold text-foreground" },
                          "Knowledge Base export",
                        ),
                        h(
                          "p",
                          { className: "text-quiet" },
                          "Archive rendered Markdown and cell outputs into a Knowledge collection.",
                        ),
                        h(
                          M.Act,
                          {
                            look: "plain",
                            icon: icons.BookOpen,
                            onClick: () => void openKbDialog(),
                            className: "h-7.5 w-fit px-2.5 text-xs",
                          },
                          "Save to Knowledge",
                        ),
                      )
                    : null,
                )
              : null,
            inspectorTab === "files"
              ? h(
                  "div",
                  { className: "flex flex-col gap-2.5" },
                  h(
                    "div",
                    { className: "flex items-center justify-between gap-2" },
                    h(
                      "p",
                      { className: "text-quiet" },
                      "Read-only index of ",
                      h(M.Mono, null, "/workspace"),
                      " on ",
                      h(M.Mono, null, effectiveMachineName),
                      ".",
                    ),
                    h(
                      P.Button,
                      {
                        type: "button",
                        size: "icon-xs",
                        variant: "ghost",
                        disabled: filesLoading,
                        "aria-label": "Refresh workspace files",
                        onClick: () => void loadWorkspaceFiles(),
                      },
                      h(icons.RefreshCw, { className: "size-3" }),
                    ),
                  ),
                  filesError ? h(M.Wrong, { said: filesError }) : null,
                  !activeSession || !isActiveSessionState(activeSession.state)
                    ? h(M.Nothing, null, "Start a kernel to browse /workspace files.")
                    : filesLoading
                      ? h("p", { className: "text-quiet" }, "Loading /workspace files…")
                      : workspaceFiles.length === 0
                        ? h(M.Nothing, null, "No files created in /workspace yet.")
                        : h(
                            M.HairlineList,
                            null,
                            ...workspaceFiles.map((f) =>
                              h(
                                "div",
                                {
                                  key: f.path,
                                  className:
                                    "flex items-center justify-between gap-2 px-2.5 py-2 font-mono text-[11px]",
                                },
                                h(
                                  "div",
                                  { className: "flex min-w-0 flex-1 items-center gap-1.5" },
                                  h(icons.FileText, { className: "size-3.5 shrink-0 text-quiet" }),
                                  h(
                                    "span",
                                    {
                                      className: "min-w-0 truncate text-foreground",
                                      title: f.path,
                                    },
                                    f.path,
                                  ),
                                ),
                                h(
                                  "div",
                                  { className: "flex shrink-0 items-center gap-2 text-quiet" },
                                  h(
                                    "span",
                                    { className: "tabular-nums" },
                                    f.kind === "dir" ? "dir" : formatBytes(f.sizeBytes),
                                  ),
                                  h(
                                    P.Button,
                                    {
                                      type: "button",
                                      size: "icon-xs",
                                      variant: "ghost",
                                      "aria-label": `Copy ${f.path}`,
                                      onClick: () => handleCopy(f.path, f.path),
                                    },
                                    copiedKey === f.path
                                      ? h(icons.Check, { className: "size-3 text-good" })
                                      : h(icons.Copy, { className: "size-3" }),
                                  ),
                                ),
                              ),
                            ),
                          ),
                )
              : null,
            inspectorTab === "api"
              ? h(
                  "div",
                  { className: "flex flex-col gap-4", "data-testid": "notebook-inspector-api-tab" },
                  h(
                    "p",
                    { className: "text-quiet" },
                    "Control exposes a standard ",
                    h(
                      "strong",
                      { className: "text-foreground" },
                      "Jupyter Server REST & WebSocket API",
                    ),
                    " authenticated by ",
                    h(M.Mono, null, "PolicyGrant"),
                    ". Connect VS Code's Jupyter extension directly to run cells on ",
                    h(M.Mono, null, effectiveMachineName),
                    ".",
                  ),
                  h(
                    "div",
                    {
                      className:
                        "flex flex-col gap-2 rounded-md border border-border bg-sidebar/50 p-3",
                    },
                    h(
                      "div",
                      { className: "flex items-center justify-between gap-2" },
                      h(
                        "span",
                        { className: "font-semibold text-foreground" },
                        "Jupyter Server URL",
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "icon-xs",
                          variant: "ghost",
                          "aria-label": "Copy Jupyter Server URL",
                          onClick: () => handleCopy("jupyter-url", jupyterApiOrigin),
                        },
                        copiedKey === "jupyter-url"
                          ? h(icons.Check, { className: "size-3 text-good" })
                          : h(icons.Copy, { className: "size-3" }),
                      ),
                    ),
                    h(
                      "code",
                      { className: "break-all font-mono text-[11px] text-soft" },
                      jupyterApiOrigin,
                    ),
                  ),
                  h(
                    "div",
                    {
                      className:
                        "flex flex-col gap-2 rounded-md border border-border bg-sidebar/50 p-3",
                    },
                    h(
                      "div",
                      { className: "flex items-center justify-between gap-2" },
                      h(
                        "span",
                        { className: "font-semibold text-foreground" },
                        "Synthesized kernelspec",
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "icon-xs",
                          variant: "ghost",
                          "aria-label": "Copy kernelspec ID",
                          onClick: () => handleCopy("kernelspec", kernelspecId),
                        },
                        copiedKey === "kernelspec"
                          ? h(icons.Check, { className: "size-3 text-good" })
                          : h(icons.Copy, { className: "size-3" }),
                      ),
                    ),
                    h(
                      "code",
                      { className: "break-all font-mono text-[11px] text-foreground" },
                      kernelspecId,
                    ),
                    h(
                      "span",
                      { className: "text-[11px] text-quiet" },
                      "Listed automatically under ",
                      h(M.Mono, null, "GET /api/kernelspecs"),
                    ),
                  ),
                  h(M.Facts, {
                    facts: [
                      { label: "Contents", value: h(M.Mono, null, "/api/contents/*") },
                      { label: "Kernels", value: h(M.Mono, null, "/api/kernels") },
                      {
                        label: "Channels WS",
                        value: h(M.Mono, null, "v1.kernel.websocket.jupyter.org"),
                      },
                      {
                        label: "Auth",
                        value: h(M.Mono, null, "Authorization: token <PolicyGrant>"),
                      },
                    ],
                  }),
                  h(
                    M.Act,
                    {
                      look: "plain",
                      icon: icons.Plug,
                      onClick: () => setVscodeOpen(true),
                      className: "h-7.5 w-fit px-2.5 text-xs",
                    },
                    "VS Code connection steps",
                  ),
                )
              : null,
          ),
        )
      : undefined;

    const iframeSrc = activeNotebook
      ? `/v1/plugins/notebooks/jupyter-api/notebooks/${encodeURIComponent(activeNotebook.id)}.ipynb?theme=${
          isDark ? "dark" : "light"
        }`
      : "";

    return h(
      M.Workbench,
      null,
      // Top WorkbenchBar (<= 1 primary CTA)
      h(M.WorkbenchBar, {
        crumbs: [
          {
            label: "Notebooks",
            href: "#/plugins/notebooks",
            onClick: (e) => {
              e.preventDefault();
              setMobileRailOpen(true);
            },
          },
        ],
        title: showLauncher
          ? "New notebook"
          : activeNotebook
            ? h("span", { className: "font-mono" }, normalizeTitleToFilename(activeNotebook.title))
            : "Notebooks",
        meta:
          !showLauncher && activeNotebook && activeTarget
            ? h("span", { className: "hidden truncate sm:inline" }, activeTarget.shortTarget)
            : undefined,
        state:
          !showLauncher && activeNotebook
            ? h(
                "span",
                { "data-testid": "notebook-kernel-status", className: "inline-flex" },
                h(
                  M.Status,
                  { tone: perms.isReadOnly ? "none" : statusMeta.tone },
                  perms.isReadOnly ? "Read-only" : statusMeta.label,
                ),
              )
            : undefined,
        actions: h(
          "div",
          { className: "flex max-w-full flex-wrap items-center gap-1.5" },
          h(
            P.Button,
            {
              type: "button",
              size: "xs",
              variant: "outline",
              "data-testid": "notebooks-mobile-rail-trigger",
              onClick: () => {
                setInspectorOpen(false);
                setMobileRailOpen(true);
              },
              className: "h-7.5 gap-1.5 px-2 text-xs lg:hidden",
            },
            h(icons.PanelLeft, { className: "size-3.5" }),
            h("span", null, "Notebooks"),
          ),
          !showLauncher && activeNotebook
            ? h(
                React.Fragment,
                null,
                perms.canExecute && kernelState === "busy"
                  ? h(
                      M.Act,
                      {
                        look: "red",
                        icon: icons.Square,
                        disabled: Boolean(busyAction),
                        "data-testid": "notebook-interrupt-btn",
                        onClick: () => void handleInterrupt(),
                        className: "h-7.5 px-2.5 text-xs",
                      },
                      "Interrupt",
                    )
                  : null,
                perms.canExecute && (kernelState === "stopped" || kernelState === "disconnected")
                  ? h(
                      M.Act,
                      {
                        look: "main",
                        icon: icons.Play,
                        disabled: Boolean(busyAction),
                        "data-testid": "notebook-start-kernel-btn",
                        onClick: () => void handleStartKernel(),
                        className: "h-7.5 px-2.5 text-xs",
                      },
                      busyAction === "start"
                        ? "Starting…"
                        : kernelState === "disconnected"
                          ? "Reconnect"
                          : "Start kernel",
                    )
                  : null,
                perms.isReadOnly
                  ? h(
                      M.Act,
                      {
                        look: "plain",
                        icon: icons.Download,
                        onClick: () => void openExportDialog(),
                        className: "h-7.5 px-2.5 text-xs",
                      },
                      "Export .ipynb",
                    )
                  : null,
                h(
                  M.Act,
                  {
                    look: "plain",
                    icon: icons.Plug,
                    "data-testid": "notebook-vscode-btn",
                    onClick: () => setVscodeOpen(true),
                    className: "hidden h-7.5 px-2.5 text-xs md:inline-flex",
                  },
                  "Connect VS Code",
                ),
                h(
                  M.Act,
                  {
                    look: "plain",
                    icon: icons.SlidersHorizontal,
                    "data-testid": "notebook-kernel-inspector-btn",
                    onClick: () => {
                      setMobileRailOpen(false);
                      setInspectorOpen((o) => !o);
                    },
                    className: `h-7.5 px-2.5 text-xs ${inspectorOpen ? "bg-chosen" : ""}`,
                  },
                  "Kernel",
                ),
                overflowLines.length > 0
                  ? h(
                      M.Menu,
                      { lines: overflowLines },
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "icon-xs",
                          variant: "outline",
                          "data-testid": "notebook-overflow-menu",
                          "aria-label": "Notebook actions",
                          className: "size-7.5 text-soft hover:text-foreground",
                        },
                        h(icons.MoreHorizontal, { className: "size-3.5" }),
                      ),
                    )
                  : null,
              )
            : null,
        ),
      }),

      // Single-line Target Machine / Wall / Mounts / Telemetry Subbar
      !showLauncher && activeNotebook
        ? h(
            "div",
            {
              "data-testid": "notebook-kernel-subbar",
              className:
                "flex min-h-[42px] flex-none flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-border bg-surface-header/40 px-4 py-1.5 text-xs md:px-5",
            },
            h(
              "div",
              {
                className:
                  "flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1.5 sm:basis-auto sm:flex-1",
              },
              targetOptions.length > 0
                ? h(
                    M.Select,
                    {
                      "aria-label": "Target machine and device",
                      "data-testid": "notebook-target-select",
                      disabled: perms.isReadOnly || Boolean(busyAction),
                      value: activeTarget?.id || "",
                      onChange: (e) => void handleSwitchTarget(e.target.value),
                      className:
                        "w-full min-w-0 sm:w-[300px] [&_select]:h-8 [&_select]:font-mono [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs",
                    },
                    ...targetOptions.map((opt) =>
                      h(P.NativeSelectOption, { key: opt.id, value: opt.id }, opt.optionLabel),
                    ),
                  )
                : h(
                    "span",
                    { className: "font-mono text-[11px] text-quiet" },
                    "Preview runtime (no runners enrolled)",
                  ),
              h(
                "button",
                {
                  type: "button",
                  onClick: () => {
                    setInspectorTab("kernel");
                    setInspectorOpen(true);
                  },
                  title: `${effectiveImage} · ${effectiveWall} · ${
                    effectiveNetworkMode === "egress"
                      ? "Egress opt-in"
                      : "No egress (--network=none)"
                  }`,
                  className:
                    "hidden min-w-0 max-w-md cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground md:inline-flex",
                },
                h(icons.Cpu, { className: "size-3 shrink-0 text-quiet" }),
                h(
                  "span",
                  { className: "truncate" },
                  `${formatCompactImage(effectiveImage)} · ${effectiveWall} · ${
                    effectiveNetworkMode === "egress" ? "Egress" : "No egress"
                  }`,
                ),
              ),
              attachedRunId
                ? h(
                    "button",
                    {
                      type: "button",
                      onClick: () => {
                        setInspectorTab("attachments");
                        setInspectorOpen(true);
                      },
                      title: `Mounted read-only at /workspace/repo (${attachedRun?.campaignName || attachedRunId})`,
                      className:
                        "hidden max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground xl:inline-flex",
                    },
                    h(
                      "span",
                      { className: "truncate" },
                      attachedRun?.campaignName || attachedRunId,
                    ),
                  )
                : null,
              activeMounts[0]
                ? h(
                    "button",
                    {
                      type: "button",
                      onClick: () => {
                        setInspectorTab("attachments");
                        setInspectorOpen(true);
                      },
                      title: `Mounted read-only: ${String(activeMounts[0].target || activeMounts[0].artifact)}:ro`,
                      className:
                        "hidden max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground 2xl:inline-flex",
                    },
                    h(icons.HardDrive, { className: "size-3 shrink-0 text-quiet" }),
                    h(
                      "span",
                      { className: "truncate" },
                      `${String(activeMounts[0].artifact || "model")}:ro`,
                    ),
                  )
                : null,
              h(
                "span",
                { className: "font-mono text-[11px] text-quiet tabular-nums" },
                `${
                  vramTotalGiB > 0
                    ? `VRAM ${vramUsedGiB.toFixed(1)}/${vramTotalGiB.toFixed(0)} GiB · `
                    : ""
                }Idle ${
                  activeSession && isActiveSessionState(activeSession.state)
                    ? formatIdleDuration(idleSec)
                    : "stopped"
                }/${formatIdleLimit(idleTimeoutSec)}`,
              ),
            ),
          )
        : null,

      // Main Split: Left 240px Rail + Full-Height Embedded Notebook 7 Canvas + Right BesidePanel
      h(
        M.BesideHost,
        { panel: inspectorPanel, className: "overflow-hidden" },
        h(
          "div",
          { className: "flex min-h-0 min-w-0 flex-1 overflow-hidden" },
          h(
            "aside",
            {
              "aria-label": "Notebooks list",
              className:
                "hidden w-[240px] shrink-0 flex-col border-r border-border bg-sidebar lg:flex",
            },
            h(NotebooksRailContent, {
              notebooks,
              machines,
              activeId: activeNotebook?.id ?? null,
              launcherOpen: showLauncher,
              canWrite: perms.canWrite,
              search,
              onSearch: setSearch,
              onSelect: (id) => {
                setActiveNotebookId(id);
                setLauncherOpen(false);
                setNotice("");
                setError("");
              },
              onNew: () => {
                setPrefill({ machineId: "", runId: "" });
                setLauncherOpen(true);
                setNotice("");
                setError("");
              },
            }),
          ),
          h(
            "main",
            {
              className: showLauncher
                ? "min-h-0 min-w-0 flex-1 overflow-y-auto bg-background"
                : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
            },
            loading
              ? h(
                  "div",
                  { className: "flex flex-1 items-center justify-center p-6 text-xs text-quiet" },
                  "Loading notebooks…",
                )
              : showLauncher
                ? h(NewNotebookLauncher, {
                    key: `${prefill.machineId}:${prefill.runId}`,
                    targetOptions: launcherTargetOptions,
                    runs,
                    initialMachineId: prefill.machineId,
                    initialRunId: prefill.runId,
                    hasExisting: notebooks.length > 0,
                    canExecute: perms.canExecute,
                    busy: busyAction === "create",
                    error,
                    onCancel: () => setLauncherOpen(false),
                    onLaunch: (draft) => void handleLaunchNotebook(draft),
                  })
                : !activeNotebook
                  ? h(
                      "div",
                      { className: "flex flex-1 items-center justify-center p-6" },
                      h(
                        M.Empty,
                        null,
                        "No notebooks exist yet. Creating notebooks requires notebooks:write.",
                      ),
                    )
                  : h(
                      "div",
                      {
                        "data-testid": "notebooks-canvas",
                        className: "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
                      },
                      // Contextual status banners above the Notebook 7 canvas
                      notice ||
                        error ||
                        targetIsBusyStopped ||
                        perms.isReadOnly ||
                        kernelState === "starting" ||
                        kernelState === "restarting" ||
                        kernelState === "disconnected"
                        ? h(
                            "div",
                            {
                              className:
                                "flex flex-none flex-col gap-2 border-b border-border bg-background px-4 py-2.5 md:px-5",
                            },
                            notice
                              ? h(
                                  M.Callout,
                                  {
                                    tone: "good",
                                    dismissible: true,
                                    onDismiss: () => setNotice(""),
                                    className: "py-2",
                                  },
                                  h("span", { className: "text-xs text-foreground" }, notice),
                                )
                              : null,
                            error ? h(M.Wrong, { said: error }) : null,
                            targetIsBusyStopped && !error
                              ? h(
                                  M.Callout,
                                  {
                                    tone: "needs",
                                    "data-testid": "notebook-target-busy-callout",
                                    eyebrow: `Target busy · ${activeTarget.shortTarget}`,
                                    title: "Saved GPU target is currently leased by another job",
                                    action:
                                      perms.canWrite &&
                                      firstFreeTarget &&
                                      firstFreeTarget.id !== activeTarget.id
                                        ? h(
                                            M.Act,
                                            {
                                              look: "plain",
                                              disabled: Boolean(busyAction),
                                              "data-testid": "notebook-switch-free-target-btn",
                                              onClick: () =>
                                                void handleSwitchTarget(firstFreeTarget.id),
                                              className: "h-7 px-2.5 text-xs",
                                            },
                                            `Switch to ${firstFreeTarget.shortTarget}`,
                                          )
                                        : undefined,
                                  },
                                  h(
                                    "span",
                                    { className: "text-xs text-soft" },
                                    `${
                                      activeTarget.busyDeviceIds?.length
                                        ? `Busy device(s): ${activeTarget.busyDeviceIds.join(", ")}. `
                                        : ""
                                    }Auto-start was paused so you can pick a free target above or start once the lease finishes.`,
                                  ),
                                )
                              : null,
                            perms.isReadOnly
                              ? h(
                                  M.Callout,
                                  {
                                    tone: "neutral",
                                    "data-testid": "notebook-viewer-callout",
                                    eyebrow: "PolicyGrant · viewer (notebooks:read)",
                                    title: "Read-only notebook session",
                                  },
                                  "Executing code, editing cells, and restarting kernels require ",
                                  h(M.Mono, null, "notebooks:write"),
                                  " or ",
                                  h(M.Mono, null, "notebooks:execute"),
                                  ". You can still inspect outputs, kernel proofs, and export ",
                                  h(M.Mono, null, ".ipynb"),
                                  ".",
                                )
                              : null,
                            kernelState === "starting" || kernelState === "restarting"
                              ? h(
                                  M.Callout,
                                  {
                                    tone: "info",
                                    "data-testid": "notebook-starting-callout",
                                    eyebrow: `Starting kernel · ${effectiveMachineName} (${effectiveDeviceId})`,
                                    title: "Preparing isolated runtime & read-only mounts",
                                    action: perms.canExecute
                                      ? h(
                                          M.Act,
                                          {
                                            look: "plain",
                                            disabled: Boolean(busyAction),
                                            onClick: () => void handleShutdown(),
                                            className: "h-7 px-2.5 text-xs",
                                          },
                                          "Cancel start",
                                        )
                                      : undefined,
                                  },
                                  h(
                                    "span",
                                    { className: "font-mono text-[11px] text-soft" },
                                    `${effectiveImage} · ${effectiveWall} · bridging over NATS…`,
                                  ),
                                )
                              : null,
                            kernelState === "disconnected"
                              ? h(
                                  M.Callout,
                                  {
                                    tone: "wrong",
                                    "data-testid": "notebook-error-callout",
                                    eyebrow: `Kernel disconnected · ${effectiveMachineName}`,
                                    title: "Runner unreachable — kernel session ended",
                                    action: perms.canExecute
                                      ? h(
                                          M.Act,
                                          {
                                            look: "plain",
                                            icon: icons.RefreshCw,
                                            disabled: Boolean(busyAction),
                                            onClick: () => void handleStartKernel(),
                                            className: "h-7 px-2.5 text-xs",
                                          },
                                          "Retry connection",
                                        )
                                      : undefined,
                                  },
                                  h(
                                    "span",
                                    { className: "text-xs" },
                                    activeSession?.stopReason
                                      ? `Session stopped (${activeSession.stopReason}). Saved cells and outputs remain in Control PostgreSQL.`
                                      : "Saved notebook cells and outputs remain intact in Control PostgreSQL.",
                                  ),
                                )
                              : null,
                          )
                        : null,

                      // Full-height embedded Jupyter Notebook 7 iframe
                      h("iframe", {
                        key: `${activeNotebook.id}:${iframeNonce}:${isDark ? "dark" : "light"}`,
                        "data-testid": "jupyter-nb7-iframe",
                        title: `Jupyter Notebook 7 — ${normalizeTitleToFilename(activeNotebook.title)}`,
                        src: iframeSrc,
                        className: "block h-full min-h-0 w-full flex-1 border-0 bg-background",
                      }),
                    ),
          ),
        ),
      ),

      // Mobile Notebooks Drawer (< 1024px / 390px; showCloseButton={false} avoids X overlap)
      h(
        P.Sheet,
        { open: mobileRailOpen, onOpenChange: setMobileRailOpen },
        h(
          P.SheetContent,
          {
            side: "left",
            showCloseButton: false,
            className: "w-[85vw] max-w-[300px] gap-0 p-0",
          },
          h(P.SheetTitle, { className: "sr-only" }, "Notebooks list"),
          h(
            P.SheetDescription,
            { className: "sr-only" },
            "Switch between running kernels and saved notebooks or create a new notebook.",
          ),
          h(NotebooksRailContent, {
            notebooks,
            machines,
            activeId: activeNotebook?.id ?? null,
            launcherOpen: showLauncher,
            canWrite: perms.canWrite,
            search,
            onSearch: setSearch,
            onClose: () => setMobileRailOpen(false),
            onSelect: (id) => {
              setActiveNotebookId(id);
              setLauncherOpen(false);
              setMobileRailOpen(false);
              setNotice("");
              setError("");
            },
            onNew: () => {
              setPrefill({ machineId: "", runId: "" });
              setLauncherOpen(true);
              setMobileRailOpen(false);
              setNotice("");
              setError("");
            },
          }),
        ),
      ),

      // Connect VS Code ("Existing Jupyter Server") Dialog
      activeNotebook
        ? h(
            M.ResponsiveDialog,
            {
              open: vscodeOpen,
              onOpenChange: setVscodeOpen,
              title: "Connect from VS Code (Existing Jupyter Server)",
              description:
                "Control exposes the standard Jupyter Server REST + WebSocket API authenticated by PolicyGrant and backed by target-machine NATS runners.",
            },
            h(
              "div",
              {
                className: "flex flex-col gap-3.5 text-xs",
                "data-testid": "notebook-vscode-dialog",
              },
              h(
                "div",
                {
                  className:
                    "flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3",
                },
                h(
                  "div",
                  { className: "flex items-center justify-between gap-2" },
                  h(
                    "span",
                    { className: "font-semibold text-foreground" },
                    "1. Jupyter Server URL",
                  ),
                  h(
                    M.Act,
                    {
                      look: "plain",
                      icon: copiedKey === "vscode-url" ? icons.Check : icons.Copy,
                      onClick: () => handleCopy("vscode-url", jupyterApiOrigin),
                      className: "h-6.5 px-2 text-[11px]",
                    },
                    copiedKey === "vscode-url" ? "Copied" : "Copy URL",
                  ),
                ),
                h(
                  "code",
                  { className: "break-all font-mono text-[11px] text-soft" },
                  jupyterApiOrigin,
                ),
              ),
              h(
                "div",
                {
                  className:
                    "flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3",
                },
                h(
                  "span",
                  { className: "font-semibold text-foreground" },
                  "2. Authenticate with PolicyGrant token",
                ),
                h(
                  "p",
                  { className: "text-quiet" },
                  "In VS Code, choose ",
                  h(M.Mono, null, "Select Another Kernel → Existing Jupyter Server"),
                  " and paste the URL with an ",
                  h(M.Mono, null, "operator"),
                  " or ",
                  h(M.Mono, null, "autonomous_delegate"),
                  " token holding ",
                  h(M.Mono, null, "notebooks:execute"),
                  " (",
                  h(M.Mono, null, "?token=thm_tok_..."),
                  " or ",
                  h(M.Mono, null, "Authorization: token ..."),
                  ").",
                ),
              ),
              h(
                "div",
                {
                  className:
                    "flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3",
                },
                h(
                  "div",
                  { className: "flex items-center justify-between gap-2" },
                  h(
                    "span",
                    { className: "font-semibold text-foreground" },
                    "3. Pick target machine kernel",
                  ),
                  h(
                    M.Act,
                    {
                      look: "plain",
                      icon: copiedKey === "vscode-ks" ? icons.Check : icons.Copy,
                      onClick: () => handleCopy("vscode-ks", kernelspecId),
                      className: "h-6.5 px-2 text-[11px]",
                    },
                    copiedKey === "vscode-ks" ? "Copied" : "Copy ID",
                  ),
                ),
                h("code", { className: "font-mono text-[11px] text-foreground" }, kernelspecId),
                h(
                  "span",
                  { className: "text-[11px] text-quiet" },
                  `${effectiveMachineName} · ${effectiveDeviceId} · ${effectiveWall} · `,
                  h(M.Mono, null, "v1.kernel.websocket.jupyter.org"),
                ),
              ),
              h(
                "div",
                { className: "flex justify-end" },
                h(M.Act, { look: "plain", onClick: () => setVscodeOpen(false) }, "Done"),
              ),
            ),
          )
        : null,

      // Export .ipynb Dialog
      activeNotebook
        ? h(
            M.ResponsiveDialog,
            {
              open: exportOpen,
              onOpenChange: setExportOpen,
              title: `Export ${normalizeTitleToFilename(activeNotebook.title)}`,
              description: "Canonical nbformat v4.5 JSON from Control PostgreSQL.",
            },
            h(
              "div",
              { className: "flex flex-col gap-3" },
              h(
                "pre",
                {
                  className:
                    "max-h-[320px] overflow-auto rounded-md border border-border bg-sidebar p-3 font-mono text-[11px] leading-relaxed text-soft",
                },
                exportLoading ? "Loading notebook JSON…" : exportJson,
              ),
              h(
                "div",
                { className: "flex flex-wrap justify-end gap-2" },
                h(
                  M.Act,
                  {
                    look: "plain",
                    icon: copiedKey === "export-json" ? icons.Check : icons.Copy,
                    disabled: exportLoading || !exportJson,
                    onClick: () => handleCopy("export-json", exportJson),
                  },
                  copiedKey === "export-json" ? "Copied JSON" : "Copy JSON",
                ),
                h(
                  M.Act,
                  {
                    look: "main",
                    icon: icons.Download,
                    href: `/v1/plugins/notebooks/items/${encodeURIComponent(activeNotebook.id)}/export.ipynb`,
                    onClick: () => setExportOpen(false),
                  },
                  "Download .ipynb",
                ),
              ),
            ),
          )
        : null,

      // Import .ipynb Dialog
      h(
        M.ResponsiveDialog,
        {
          open: importOpen,
          onOpenChange: setImportOpen,
          title: "Import .ipynb notebook",
          description:
            "Paste or upload nbformat v4 JSON. Imported notebooks start untrusted with kernel stopped.",
        },
        h(
          "div",
          { className: "flex flex-col gap-3" },
          importErr ? h(M.Wrong, { said: importErr }) : null,
          h(
            M.Field,
            { label: "Notebook filename", htmlFor: "nb-import-title" },
            h(M.TextInput, {
              id: "nb-import-title",
              value: importTitle,
              onChange: (e) => setImportTitle(e.target.value),
              placeholder: "imported-notebook.ipynb",
              className: "max-w-none font-mono text-base sm:text-xs",
            }),
          ),
          h(P.Textarea, {
            rows: 8,
            value: importText,
            onChange: (e) => setImportText(e.target.value),
            placeholder:
              '{"nbformat": 4, "cells": [{"cell_type": "code", "source": "print(1 + 1)"}]}',
            className: "font-mono text-base sm:text-xs",
          }),
          h(
            "div",
            { className: "flex flex-wrap justify-end gap-2" },
            h(M.Act, { look: "plain", onClick: () => setImportOpen(false) }, "Cancel"),
            h(
              M.Act,
              {
                look: "main",
                icon: icons.Upload,
                disabled: busyAction === "import",
                onClick: () => void handleImportSubmit(),
              },
              busyAction === "import" ? "Importing…" : "Import notebook",
            ),
          ),
        ),
      ),

      // Save to Knowledge Dialog
      activeNotebook
        ? h(
            M.ResponsiveDialog,
            {
              open: kbOpen,
              onOpenChange: setKbOpen,
              title: "Save snapshot to Knowledge",
              description:
                "Renders notebook cells and output summaries as Markdown into a Knowledge collection.",
            },
            h(
              "div",
              { className: "flex flex-col gap-3" },
              kbErr ? h(M.Wrong, { said: kbErr }) : null,
              h(
                M.Field,
                { label: "Collection", htmlFor: "nb-kb-collection" },
                h(
                  M.Select,
                  {
                    id: "nb-kb-collection",
                    value: kbCollectionId,
                    onChange: (e) => setKbCollectionId(e.target.value),
                    className:
                      "max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs",
                  },
                  kbCollections.length === 0
                    ? h(P.NativeSelectOption, { value: "" }, "No collections available")
                    : null,
                  ...kbCollections.map((c) =>
                    h(
                      P.NativeSelectOption,
                      { key: c.collectionId, value: c.collectionId },
                      c.name || c.collectionId,
                    ),
                  ),
                ),
              ),
              h(
                M.Field,
                { label: "Document path", htmlFor: "nb-kb-path" },
                h(M.TextInput, {
                  id: "nb-kb-path",
                  value: kbPath,
                  onChange: (e) => setKbPath(e.target.value),
                  placeholder: "notebooks/analysis.md",
                  className: "max-w-none font-mono text-base sm:text-xs",
                }),
              ),
              h(
                "div",
                { className: "flex flex-wrap justify-end gap-2" },
                h(M.Act, { look: "plain", onClick: () => setKbOpen(false) }, "Cancel"),
                h(
                  M.Act,
                  {
                    look: "main",
                    icon: icons.BookOpen,
                    disabled: busyAction === "kb" || !kbCollectionId,
                    onClick: () => void handleSnapshotKb(),
                  },
                  busyAction === "kb" ? "Saving…" : "Save snapshot",
                ),
              ),
            ),
          )
        : null,

      // Reset Workspace Confirm
      h(M.Confirm, {
        open: confirmResetOpen,
        onOpenChange: setConfirmResetOpen,
        title: activeNotebook
          ? `Reset workspace for "${normalizeTitleToFilename(activeNotebook.title)}"?`
          : "Reset workspace?",
        text: "This stops any active kernel and removes the persistent /workspace volume on the runner. Saved cells and read-only mounts remain intact.",
        keep: "Keep workspace",
        lose: "Reset workspace",
        onLose: () => void handleResetWorkspace(),
      }),

      // Delete Notebook Confirm
      h(M.Confirm, {
        open: confirmDeleteOpen,
        onOpenChange: setConfirmDeleteOpen,
        title: activeNotebook
          ? `Delete "${normalizeTitleToFilename(activeNotebook.title)}"?`
          : "Delete notebook?",
        text: "This shuts down any active kernel on the target machine and permanently removes the notebook and its persistent workspace.",
        keep: "Keep notebook",
        lose: "Delete notebook",
        onLose: () => void handleDeleteNotebook(),
      }),
    );
  };
}

function makeMachineDetailNotebookKernels(rt, icons) {
  const { React, magnesium } = rt;
  const { useState, useEffect, useMemo, useCallback } = React;
  const h = React.createElement;
  const M = magnesium.parts;
  const P = magnesium.primitives;

  return function MachineDetailNotebookKernels({ client, machine, grant, navigate }) {
    const perms = useMemo(() => evaluateNotebookPermissions(grant), [grant]);
    const [sessions, setSessions] = useState([]);
    const [notebookTitles, setNotebookTitles] = useState({});
    const [loading, setLoading] = useState(true);
    const [hidden403, setHidden403] = useState(false);
    const [error, setError] = useState("");
    const [confirmStop, setConfirmStop] = useState(null);
    const [stoppingId, setStoppingId] = useState("");

    const go = useCallback(
      (hash) => {
        if (typeof navigate === "function") navigate(hash);
        else if (typeof window !== "undefined") window.location.hash = hash;
      },
      [navigate],
    );

    const load = useCallback(async () => {
      if (!machine?.machineId) return;
      setError("");
      try {
        const [sessRes, nbRes] = await Promise.all([
          client.callPlugin("GET", "/v1/plugins/notebooks/sessions", {
            machineId: machine.machineId,
            activeOnly: true,
          }),
          client.callPlugin("GET", "/v1/plugins/notebooks/items").catch(() => ({ notebooks: [] })),
        ]);
        const list = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
        setSessions(list);
        const map = {};
        for (const nb of Array.isArray(nbRes?.notebooks) ? nbRes.notebooks : []) {
          if (nb?.id) map[nb.id] = nb.title || nb.id;
        }
        setNotebookTitles(map);
      } catch (err) {
        if (is403(err)) {
          setHidden403(true);
        } else {
          setError(errMsg(err));
        }
      } finally {
        setLoading(false);
      }
    }, [client, machine?.machineId]);

    useEffect(() => {
      void load();
    }, [load]);

    const handleStop = async (sess) => {
      if (!sess?.sessionId || !perms.canExecute) return;
      setStoppingId(sess.sessionId);
      setError("");
      try {
        await client.callPlugin(
          "POST",
          `/v1/plugins/notebooks/sessions/${encodeURIComponent(sess.sessionId)}/stop`,
          { reason: "machine_detail_stop" },
        );
        await load();
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setStoppingId("");
      }
    };

    if (hidden403) return null;

    const machineName = machine.name || machine.machineId;

    return h(
      "div",
      {
        "data-testid": "machine-detail-notebook-kernels",
        className: "flex min-w-0 flex-col gap-3",
      },
      h(
        "div",
        { className: "flex flex-wrap items-start justify-between gap-2" },
        h(
          "div",
          { className: "flex flex-col gap-0.5" },
          h(
            "h2",
            { className: "text-sm font-semibold text-foreground" },
            "Active notebook kernels",
          ),
          h(
            "p",
            { className: "text-xs text-quiet" },
            "Interactive Jupyter kernels currently holding device leases on ",
            h("span", { className: "font-mono text-soft" }, machineName),
            ".",
          ),
        ),
        perms.canWrite
          ? h(
              P.Button,
              {
                type: "button",
                size: "xs",
                variant: "outline",
                onClick: () =>
                  go(`#/plugins/notebooks?machine=${encodeURIComponent(machine.machineId)}&new=1`),
                className: "h-7 gap-1 px-2 text-xs",
              },
              h(icons.Plus, { className: "size-3" }),
              "New notebook here",
            )
          : null,
      ),
      error ? h(M.Wrong, { said: error }) : null,
      loading
        ? h(
            "div",
            { className: "rounded-md border border-border px-3.5 py-3 text-xs text-quiet" },
            "Checking active notebook kernels…",
          )
        : sessions.length === 0
          ? h(
              "div",
              {
                className:
                  "rounded-md border border-dashed border-border px-3.5 py-4 text-xs text-quiet",
              },
              "No active notebook kernels running on ",
              h("span", { className: "font-mono" }, machineName),
              ".",
            )
          : h(
              "div",
              { className: "border-y border-border bg-background" },
              h(
                "div",
                {
                  "aria-hidden": "true",
                  className:
                    "hidden border-b border-border bg-surface-header px-3 py-2 text-[11.5px] font-semibold text-quiet md:grid md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_auto] md:items-center md:gap-3",
                },
                h("span", null, "Notebook"),
                h("span", null, "Device lease"),
                h("span", null, "Runtime & wall"),
                h("span", null, "VRAM & idle"),
                h("span", { className: "text-right" }, "Actions"),
              ),
              h(
                "div",
                { className: "divide-y divide-border" },
                ...sessions.map((sess) => {
                  const st = kernelStatusMeta(sess.state);
                  const nbLabel = sess.notebookId
                    ? normalizeTitleToFilename(notebookTitles[sess.notebookId] || sess.notebookId)
                    : sess.sessionId;
                  const devId =
                    Array.isArray(sess.deviceIds) && sess.deviceIds.length > 0
                      ? sess.deviceIds.join(", ")
                      : "cpu:0";
                  const shareText =
                    sess.milliShare > 0
                      ? Array.isArray(sess.deviceIds) && sess.deviceIds.length > 1
                        ? `All ${sess.deviceIds.length} GPUs`
                        : `${(sess.milliShare / 1000).toFixed(1)} GPU`
                      : "CPU";
                  const vramUsed = sess.telemetry?.vramUsedBytes;
                  const vramTotal = sess.telemetry?.vramTotalBytes;
                  const vramText =
                    Number.isFinite(Number(vramTotal)) && Number(vramTotal) > 0
                      ? `${((Number(vramUsed) || 0) / (1024 * 1024 * 1024)).toFixed(1)}/${(
                          Number(vramTotal) / (1024 * 1024 * 1024)
                        ).toFixed(0)} GiB`
                      : "CPU";
                  const idleLabel = formatIdleDuration(sess.telemetry?.idleSec ?? 0);

                  return h(
                    "div",
                    {
                      key: sess.sessionId,
                      className:
                        "grid grid-cols-1 items-start gap-2 px-3 py-2.5 text-xs md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_auto] md:items-center md:gap-3",
                    },
                    h(
                      "div",
                      { className: "flex min-w-0 flex-col gap-0.5" },
                      h(
                        "div",
                        { className: "flex min-w-0 flex-wrap items-center gap-2" },
                        h(icons.FileCode2, { className: "size-3.5 shrink-0 text-quiet" }),
                        h(
                          "span",
                          { className: "min-w-0 truncate font-mono font-medium text-foreground" },
                          nbLabel,
                        ),
                        h(M.Status, { tone: st.tone, className: "text-[11.5px]" }, st.label),
                      ),
                      h(
                        "span",
                        { className: "pl-5 font-mono text-[10.5px] text-quiet" },
                        `Client: ${formatClientKind(sess.clientKind)} · ${resolveDisplayKernelSpec(sess.kernelSpec, null, sess.machineId, devId)}`,
                      ),
                    ),
                    h(
                      "div",
                      { className: "font-mono text-[11.5px] text-soft" },
                      `${devId} · ${shareText}`,
                    ),
                    h(
                      "div",
                      { className: "truncate font-mono text-[11.5px] text-quiet" },
                      `${sess.image || "default"} · ${sess.wallId || machine.wallPlugin || "wall"}`,
                    ),
                    h(
                      "div",
                      { className: "font-mono text-[11.5px] text-soft tabular-nums" },
                      `${vramText} · ${idleLabel}`,
                    ),
                    h(
                      "div",
                      {
                        className:
                          "flex shrink-0 items-center justify-start gap-1.5 md:justify-end",
                      },
                      sess.notebookId
                        ? h(
                            P.Button,
                            {
                              type: "button",
                              size: "xs",
                              variant: "outline",
                              onClick: () =>
                                go(
                                  `#/plugins/notebooks?notebook=${encodeURIComponent(sess.notebookId)}`,
                                ),
                            },
                            "Open",
                          )
                        : null,
                      perms.canExecute
                        ? h(
                            P.Button,
                            {
                              type: "button",
                              size: "xs",
                              variant: "outline",
                              disabled: stoppingId === sess.sessionId,
                              onClick: () => setConfirmStop(sess),
                              className:
                                "border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong",
                            },
                            stoppingId === sess.sessionId ? "Stopping…" : "Shutdown",
                          )
                        : null,
                    ),
                  );
                }),
              ),
            ),
      h(M.Confirm, {
        open: confirmStop !== null,
        onOpenChange: (open) => {
          if (!open) setConfirmStop(null);
        },
        title: confirmStop
          ? `Shut down kernel for ${
              confirmStop.notebookId
                ? normalizeTitleToFilename(
                    notebookTitles[confirmStop.notebookId] || confirmStop.notebookId,
                  )
                : confirmStop.sessionId
            }?`
          : "Shut down kernel?",
        text: "This stops the Python process inside the runner wall and releases its device lease immediately. Saved cells remain intact.",
        keep: "Keep running",
        lose: "Shut down kernel",
        onLose: () => {
          if (confirmStop) void handleStop(confirmStop);
        },
      }),
    );
  };
}

export function registerNotebooksUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt || typeof rt.registerTab !== "function") return () => {};

  const h = rt.React.createElement;
  const P = rt.magnesium.primitives;
  const icons = makeIcons(rt);
  const Workbench = makeNotebooksWorkbench(rt, icons);
  const MachineDetailKernels = makeMachineDetailNotebookKernels(rt, icons);

  const disposers = [];
  if (typeof rt.unregisterPlugin === "function") {
    rt.unregisterPlugin(PLUGIN_NAME);
  }

  disposers.push(
    rt.registerTab({
      id: TAB_ID,
      label: "Notebooks",
      pluginName: PLUGIN_NAME,
      icon: icons.NotebookPen,
      navSection: "primary",
      navOrder: 30,
      layout: "workbench",
      showInNav: true,
      render: (ctx) => h(Workbench, ctx),
    }),
  );

  if (typeof rt.registerSlot === "function") {
    disposers.push(
      rt.registerSlot({
        id: "notebooks-machine-kernels",
        pluginName: PLUGIN_NAME,
        slot: "compute.machine.detail",
        order: 40,
        render: (slotCtx) =>
          slotCtx.machine
            ? h(MachineDetailKernels, {
                client: slotCtx.client,
                machine: slotCtx.machine,
                grant: slotCtx.grant,
                navigate: slotCtx.navigate,
              })
            : null,
      }),
    );

    disposers.push(
      rt.registerSlot({
        id: "notebooks-open-run",
        pluginName: PLUGIN_NAME,
        slot: "run.header.action",
        order: 30,
        render: (slotCtx) => {
          const runObj = slotCtx.runContext?.run;
          const runId = slotCtx.runId || runObj?.runId;
          if (!runId) return null;
          const perms = evaluateNotebookPermissions(slotCtx.grant);
          const machineId = runObj?.config?.runtime?.machineId || runObj?.config?.machineId || "";
          return h(
            P.DropdownMenuItem,
            {
              "data-testid": "menu-item-open-in-notebooks",
              onSelect: () => {
                const qs = new URLSearchParams();
                qs.set("run", runId);
                if (machineId) qs.set("machine", String(machineId));
                if (perms.canWrite) qs.set("new", "1");
                const hash = `#/plugins/notebooks?${qs.toString()}`;
                if (typeof slotCtx.navigate === "function") slotCtx.navigate(hash);
                else if (typeof window !== "undefined") window.location.hash = hash;
              },
              className:
                "h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet",
            },
            h(icons.NotebookPen, { className: "size-3.5" }),
            h("span", null, "Open in Notebooks"),
          );
        },
      }),
    );
  }

  return () => {
    for (const dispose of disposers) dispose();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerNotebooksUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
