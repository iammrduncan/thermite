import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  HelpCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";
import { LocalRunnerCard } from "./LocalRunnerCard.tsx";
import { goPluginHash, PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { FieldInput, useAsync, useForm } from "./ui.tsx";

const REVERIFY_POLL_MS = 1500;
const REVERIFY_TIMEOUT_MS = 10_000;

type ComputeFilter = "all" | "cuda" | "mlx" | "cpu";
type JoinPlatform = "linux" | "macos" | "cli";
type JoinWall = "container" | "host";

const PLATFORM_OPTIONS = [
  { value: "linux", label: "Linux (systemd)" },
  { value: "macos", label: "macOS MLX (launchd)" },
  { value: "cli", label: "CLI Join" },
] as const;

const WALL_DIAG_COMMANDS = [
  {
    label: "runner service status",
    cmd: "sudo systemctl status thermite-runner.service",
  },
  {
    label: "runner service logs",
    cmd: "sudo journalctl -u thermite-runner.service -n 40 --no-pager",
  },
  {
    label: "control and bus logs",
    cmd: "sudo thermite logs --tail 40 control nats",
  },
] as const;

type ReverifyPoll = Readonly<{
  prevWallPassed: boolean;
  prevWallDetail: string | undefined;
  prevWallProofDigest: string | undefined;
  prevStatus: string;
  deadline: number;
  tick: number;
}>;

type PoolAllocationSummary = Readonly<{
  reserved: string;
  available: string;
  runCount: number;
}>;

function matchesPoolFilter(m: Api.MachineSummary, filter: ComputeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "cuda") {
    return m.devices.some(
      (d) =>
        d.kind.toLowerCase() === "cuda" || Boolean(d.capabilities?.some((c) => /cuda/i.test(c))),
    );
  }
  if (filter === "mlx") {
    return m.devices.some((d) => {
      const k = d.kind.toLowerCase();
      return (
        k === "mps" ||
        k === "metal" ||
        k === "mlx" ||
        Boolean(d.capabilities?.some((c) => /metal|mps|mlx/i.test(c)))
      );
    });
  }
  return m.devices.some((d) => d.kind.toLowerCase() === "cpu");
}

function matchesSearch(m: Api.MachineSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (m.name.toLowerCase().includes(q)) return true;
  if (m.machineId.toLowerCase().includes(q)) return true;
  if (m.wallPlugin.toLowerCase().includes(q)) return true;
  if (m.transport?.toLowerCase().includes(q)) return true;
  return m.devices.some(
    (d) =>
      d.name.toLowerCase().includes(q) ||
      d.kind.toLowerCase().includes(q) ||
      Boolean(d.capabilities?.some((c) => c.toLowerCase().includes(q))),
  );
}

const DEFAULT_JOIN_SCRIPT_URL = "https://usethermite.com/join.sh";

function quoteShellArg(raw: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(raw)) return raw;
  return `'${raw.replaceAll("'", "'\\''")}'`;
}

function buildJoinCommand(
  platform: JoinPlatform,
  origin: string,
  token: string,
  wall: JoinWall,
  label: string,
  install?: { joinScriptUrl?: string; appTarballUrl?: string },
): string {
  const safeName = label.trim() ? ` --name ${quoteShellArg(label.trim())}` : "";
  const joinUrl = install?.joinScriptUrl?.trim() || DEFAULT_JOIN_SCRIPT_URL;
  const tarEnv = install?.appTarballUrl?.trim()
    ? `THERMITE_APP_TARBALL_URL=${install.appTarballUrl.trim()} `
    : "";
  if (platform === "linux") {
    return `curl -fsSL ${joinUrl} | sudo ${tarEnv}sh -s -- ${origin} --token ${token} --wall ${wall}${safeName}`;
  }
  if (platform === "macos") {
    return `curl -fsSL ${joinUrl} | ${tarEnv}sh -s -- ${origin} --token ${token} --wall host${safeName}`;
  }
  return `thermite join ${origin} --token ${token}${safeName}`;
}

function summarizePoolAllocation(
  openRuns: readonly Api.RunSummary[],
  pool: Api.MachineResourceSummary,
): PoolAllocationSummary | null {
  let cpuCores = 0;
  let memoryMb = 0;
  let gpuCount = 0;
  let gpuMemoryMb = 0;
  let runCount = 0;

  for (const r of openRuns) {
    const res = r.resources;
    if (!res) continue;
    const slices = res.machines && res.machines.length > 0 ? res.machines : [res];
    let claimed = false;
    for (const s of slices) {
      if (typeof s.cpuCores === "number" && Number.isFinite(s.cpuCores) && s.cpuCores > 0) {
        cpuCores += s.cpuCores;
        claimed = true;
      }
      if (typeof s.memoryMb === "number" && Number.isFinite(s.memoryMb) && s.memoryMb > 0) {
        memoryMb += s.memoryMb;
        claimed = true;
      }
      if (typeof s.gpuCount === "number" && Number.isFinite(s.gpuCount) && s.gpuCount > 0) {
        gpuCount += s.gpuCount;
        claimed = true;
      }
      if (
        typeof s.gpuMemoryMb === "number" &&
        Number.isFinite(s.gpuMemoryMb) &&
        s.gpuMemoryMb > 0
      ) {
        gpuMemoryMb += s.gpuMemoryMb;
        claimed = true;
      }
    }
    if (claimed) runCount += 1;
  }

  if (runCount === 0) return null;

  const reserved = Api.formatResourceAllocation({
    ...(cpuCores > 0 ? { cpuCores } : {}),
    ...(memoryMb > 0 ? { memoryMb } : {}),
    ...(gpuCount > 0 ? { gpuCount } : {}),
    ...(gpuMemoryMb > 0 ? { gpuMemoryMb } : {}),
  });
  if (!reserved) return null;

  const availParts: string[] = [];
  if (pool.cpuCores > 0) {
    const availCores = Math.max(0, pool.cpuCores - cpuCores);
    const fmtCores = Number.isInteger(availCores) ? availCores : Number(availCores.toFixed(1));
    availParts.push(`${fmtCores} ${fmtCores === 1 ? "CPU core" : "CPU cores"}`);
  }
  if (pool.ramBytes > 0) {
    const poolRamMb = Math.floor(pool.ramBytes / 1024 ** 2);
    const availRamMb = Math.max(0, poolRamMb - memoryMb);
    availParts.push(`${availRamMb > 0 ? Api.formatMemoryMb(availRamMb) : "0 MiB"} RAM`);
  }
  if (pool.gpus.length > 0) {
    const availGpus = Math.max(0, pool.gpus.length - gpuCount);
    const base = `${availGpus} ${availGpus === 1 ? "GPU" : "GPUs"}`;
    if (pool.totalGpuVramBytes > 0) {
      const poolVramMb = Math.floor(pool.totalGpuVramBytes / 1024 ** 2);
      const availVramMb = Math.max(0, poolVramMb - gpuMemoryMb);
      const vramLabel = availVramMb > 0 ? Api.formatMemoryMb(availVramMb) : "0 MiB";
      availParts.push(`${base} (${vramLabel} VRAM)`);
    } else {
      availParts.push(base);
    }
  }

  return { reserved, available: availParts.join(" · "), runCount };
}

export function proofDigestPrefix(digest: string): string {
  const limit = digest.startsWith("sha256:") ? 19 : 12;
  return digest.length > limit ? `${digest.slice(0, limit)}…` : digest;
}

const TRAILING_CORES_RE = /\s*\(\d+\s+cores?\)\s*$/i;

export function formatMachineStatusLabel(status: string): string {
  if (!status) return "Unknown";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function formatBytesOrZero(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  return Api.formatBytes(bytes) || "0 MiB";
}

export function formatCardCapacityParts(
  summary: Api.MachineResourceSummary,
  heartbeatAge: string,
): string[] {
  const parts: string[] = [];
  if (summary.cpuCores > 0) {
    parts.push(`${summary.cpuCores} ${summary.cpuCores === 1 ? "core" : "cores"}`);
  }
  if (summary.ramBytes > 0) {
    parts.push(`${Api.formatBytes(summary.ramBytes)} RAM`);
  }
  if (summary.gpus.length > 0) {
    const gpuLabel = `${summary.gpus.length} ${summary.gpus.length === 1 ? "GPU" : "GPUs"}`;
    const vram =
      summary.totalGpuVramBytes > 0
        ? Api.formatMemoryMb(summary.totalGpuVramBytes / 1024 ** 2)
        : "";
    parts.push(vram ? `${gpuLabel} (${vram} VRAM)` : gpuLabel);
  }
  if (heartbeatAge) {
    parts.push(`heartbeat ${heartbeatAge}`);
  }
  return parts;
}

export function formatDeviceModelName(device: Api.DeviceInfo, stripTrailingCores: boolean): string {
  const raw = device.name.trim();
  if (!stripTrailingCores) return raw;
  const cleaned = raw.replace(TRAILING_CORES_RE, "").trim();
  return cleaned || raw;
}

export function formatDeviceMemorySpec(
  usedBytes: number | undefined,
  totalBytes: number | undefined,
  isGpu: boolean,
): string {
  const unitTag = isGpu ? " VRAM" : "";
  if (usedBytes !== undefined && Number.isFinite(usedBytes) && usedBytes >= 0) {
    if (totalBytes && totalBytes > 0) {
      if (usedBytes >= 1024 ** 3 && totalBytes >= 1024 ** 3) {
        return `${(usedBytes / 1024 ** 3).toFixed(1)} / ${(totalBytes / 1024 ** 3).toFixed(1)} GiB${unitTag} used`;
      }
      return `${formatBytesOrZero(usedBytes)} / ${Api.formatBytes(totalBytes)}${unitTag} used`;
    }
    if (usedBytes > 0) {
      return `${Api.formatBytes(usedBytes)}${unitTag} used`;
    }
  }
  if (isGpu && totalBytes && totalBytes > 0) {
    return `${Api.formatBytes(totalBytes)} VRAM`;
  }
  return "";
}

export function formatDeviceCapabilities(device: Api.DeviceInfo): string {
  if (!device.capabilities?.length) return "";
  const kindLower = device.kind.toLowerCase();
  const filtered = device.capabilities.filter((cap) => {
    const c = cap.toLowerCase();
    return c !== kindLower && !(kindLower !== "cpu" && c === "gpu");
  });
  return filtered.join(" · ");
}

export function matchDeviceProbe(
  device: Api.DeviceInfo,
  probes?: readonly Api.MachineDeviceProbe[],
): Api.MachineDeviceProbe | undefined {
  if (!probes?.length) return undefined;
  const kind = device.kind.toLowerCase();
  const normalized = kind === "mps" || kind === "mlx" ? "metal" : kind;
  return probes.find((p) => {
    const pid = p.devicePluginId.toLowerCase();
    return pid === normalized || pid === `device-${normalized}` || pid.endsWith(`-${normalized}`);
  });
}

export function formatDeviceProbeSummary(probe: Api.MachineDeviceProbe): string {
  const entries = Object.entries(probe.probes ?? {});
  if (probe.ok) {
    if (entries.length > 0) {
      return entries
        .slice(0, 3)
        .map(([k, v]) => (v === "ok" || v === "ready" ? `${k} ready` : `${k}: ${v}`))
        .join(" · ");
    }
    return probe.detail?.trim() || "Ready";
  }
  return (
    probe.detail?.trim() ||
    entries
      .filter(([, v]) => v !== "ok" && v !== "ready")
      .map(([k, v]) => `${k}: ${v}`)
      .join(" · ") ||
    "Probe failed"
  );
}

const FIX_CMD_RE =
  /['`]((?:sudo\s+)?(?:nvidia-ctk|apt-get|dnf|pacman|usermod|systemctl|podman|thermite)\s+[^'`\n]+)['`]/;

export function extractRemediationCommand(
  machine: Api.MachineSummary,
  failingProbes: readonly Api.MachineDeviceProbe[],
): string | null {
  const candidates = [
    machine.wallDetail,
    ...failingProbes.map((p) => p.detail),
    ...failingProbes.flatMap((p) => Object.values(p.probes ?? {})),
  ];
  for (const text of candidates) {
    if (!text) continue;
    const m = FIX_CMD_RE.exec(text);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

export function formatCacheSummary(caps?: Api.MachineRuntimeCapabilities): string {
  if (!caps) return "";
  const used =
    typeof caps.cacheUsedBytes === "number" && Number.isFinite(caps.cacheUsedBytes)
      ? formatBytesOrZero(caps.cacheUsedBytes)
      : "";
  const limit =
    typeof caps.cacheLimitBytes === "number" &&
    Number.isFinite(caps.cacheLimitBytes) &&
    caps.cacheLimitBytes > 0
      ? Api.formatBytes(caps.cacheLimitBytes)
      : "";
  if (used && limit) return `${used} / ${limit}`;
  if (used) return used;
  if (limit) return `0 MiB / ${limit}`;
  return "";
}

export function MachineIdCopy({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const textRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const shortId = id.length > 14 ? `${id.slice(0, 12)}…` : id;

  return (
    <button
      type="button"
      title={`Copy machine ID (${id})`}
      aria-label={`Copy machine ID ${id}`}
      className="inline-flex max-w-full items-center gap-1 rounded-xs px-1 py-0.5 font-mono text-[11px] text-muted-foreground/75 transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => {
        void M.copyText(id).then((done) => {
          if (done) {
            setCopied(true);
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 2000);
          } else if (textRef.current) {
            getSelection()?.selectAllChildren(textRef.current);
          }
        });
      }}
    >
      <span ref={textRef} className="truncate">
        {shortId}
      </span>
      {copied ? (
        <CheckIcon className="size-3 shrink-0 text-good" aria-hidden="true" />
      ) : (
        <CopyIcon className="size-3 shrink-0" aria-hidden="true" />
      )}
    </button>
  );
}

export function WallStatusPopover({
  machine,
  onRefresh,
}: {
  machine: Api.MachineSummary;
  onRefresh: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [poll, setPoll] = useState<ReverifyPoll | null>(null);
  const [copiedCmd, setCopiedCmd] = useState("");

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!poll) return;
    const updated =
      machine.wallPassed !== poll.prevWallPassed ||
      machine.wallDetail !== poll.prevWallDetail ||
      machine.wallProofDigest !== poll.prevWallProofDigest ||
      machine.status !== poll.prevStatus;
    if (updated) {
      setPoll(null);
      setNote(machine.wallPassed ? "Wall verified." : "Wall status updated.");
      return;
    }
    const remaining = poll.deadline - Date.now();
    if (remaining <= 0) {
      setPoll(null);
      setNote("Verification requested. Refresh shortly if still running.");
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        void Promise.resolve(onRefreshRef.current())
          .catch(() => {
            // Ignore transient refresh failures while polling for wall re-verification; next tick retries.
          })
          .finally(() => {
            if (!cancelled) setPoll((p) => (p ? { ...p, tick: p.tick + 1 } : null));
          });
      },
      Math.min(REVERIFY_POLL_MS, remaining),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [poll, machine.wallPassed, machine.wallDetail, machine.wallProofDigest, machine.status]);

  const onReverify = () => {
    if (busy || poll || machine.status === "retired") return;
    setBusy(true);
    setErr("");
    setNote("");
    const snapshot = {
      prevWallPassed: machine.wallPassed,
      prevWallDetail: machine.wallDetail,
      prevWallProofDigest: machine.wallProofDigest,
      prevStatus: machine.status,
    };
    void Api.reverifyMachine(machine.machineId)
      .then(
        () => {
          setPoll({ ...snapshot, deadline: Date.now() + REVERIFY_TIMEOUT_MS, tick: 0 });
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(false));
  };

  const onCopy = (cmd: string) => {
    void M.copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedCmd(cmd);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedCmd(""), 2000);
    });
  };

  const heartbeatAge = Api.formatRelativeAge(machine.lastHeartbeatAt);
  const requesting = busy || Boolean(poll);

  return (
    <P.Popover>
      <P.PopoverTrigger asChild>
        <P.Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Wall verification status and diagnostics"
          className="size-5 rounded-xs text-quiet hover:text-foreground"
        >
          <HelpCircleIcon className="size-3" aria-hidden="true" />
        </P.Button>
      </P.PopoverTrigger>
      <P.PopoverContent align="start" className="w-96 max-w-[calc(100vw-2rem)] gap-3 p-3.5 text-xs">
        <P.PopoverHeader>
          <P.PopoverTitle className="text-xs font-semibold text-foreground">
            Wall verification
          </P.PopoverTitle>
        </P.PopoverHeader>

        {machine.wallPassed ? (
          <M.Callout tone="good" eyebrow="Wall self-test passed" className="px-2.5 py-2">
            <div className="flex flex-col gap-1 text-xs">
              {machine.wallProofDigest && (
                <p className="text-soft">
                  Proof:{" "}
                  <span className="font-mono" title={machine.wallProofDigest}>
                    {proofDigestPrefix(machine.wallProofDigest)}
                  </span>
                </p>
              )}
              {heartbeatAge && <p className="text-quiet">Last heartbeat: {heartbeatAge}</p>}
            </div>
          </M.Callout>
        ) : (
          <M.Callout tone="needs" eyebrow="Wall unverified" className="px-2.5 py-2">
            <div className="flex flex-col gap-1 text-xs">
              <p className="leading-relaxed text-needs">
                {machine.wallDetail
                  ? machine.wallDetail
                  : heartbeatAge
                    ? `Runner connected (last heartbeat ${heartbeatAge}), waiting for wall self-test result.`
                    : "Waiting for the runner service to connect and send its first heartbeat."}
              </p>
              {machine.wallDetail && heartbeatAge && (
                <p className="text-quiet">Last heartbeat: {heartbeatAge}</p>
              )}
            </div>
          </M.Callout>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            disabled={requesting || machine.status === "retired"}
            onClick={onReverify}
          >
            <RefreshCwIcon
              className={requesting ? "size-3 animate-spin" : "size-3"}
              aria-hidden="true"
            />
            {requesting ? "Re-verifying..." : "Re-verify wall"}
          </P.Button>
          {requesting && <span className="text-quiet">Verification requested...</span>}
          {!requesting && note && <span className="text-quiet">{note}</span>}
          {err && <span className="text-wrong">{err}</span>}
        </div>

        <P.Separator />

        <div className="flex flex-col gap-1.5">
          <span className="font-semibold text-foreground">CLI diagnostics</span>
          <ul className="flex flex-col gap-1.5">
            {WALL_DIAG_COMMANDS.map((item) => {
              const copied = copiedCmd === item.cmd;
              return (
                <li
                  key={item.cmd}
                  className="flex items-center gap-1.5 rounded-md border border-border bg-sidebar px-2 py-1.5"
                >
                  <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground">
                    {item.cmd}
                  </code>
                  <P.Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={copied ? `Copied ${item.label}` : `Copy ${item.label}`}
                    onClick={() => onCopy(item.cmd)}
                    className="shrink-0 text-quiet hover:text-foreground"
                  >
                    {copied ? (
                      <CheckIcon className="size-3 text-good" aria-hidden="true" />
                    ) : (
                      <CopyIcon className="size-3" aria-hidden="true" />
                    )}
                  </P.Button>
                </li>
              );
            })}
          </ul>
        </div>
      </P.PopoverContent>
    </P.Popover>
  );
}

export function ComputeView({
  client,
  onNavigate,
}: {
  client: ThermiteClient;
  onNavigate?: (hash: string) => void;
}) {
  const id = useId();
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");
  const [reverifyBusyId, setReverifyBusyId] = useState("");
  const [pruneBusyId, setPruneBusyId] = useState("");
  const [machineNotice, setMachineNotice] = useState<Record<string, string>>({});
  const [copiedFixId, setCopiedFixId] = useState("");
  const [pendingAction, setPendingAction] = useState<{
    machine: Api.MachineSummary;
    action: "machines.drain" | "machines.retire";
  } | null>(null);
  const [open, setOpenState] = useState(false);
  const [filter, setFilter] = useState<ComputeFilter>("all");
  const [search, setSearch] = useState("");
  const [platform, setPlatform] = useState<JoinPlatform>("linux");
  const [joinWall, setJoinWall] = useState<JoinWall>("container");
  const [modalMode, setModalMode] = useState<"plugin" | "direct">("plugin");
  const [mint, setMint] = useState({
    busy: false,
    err: "",
    token: "",
    expiresAt: "",
    label: "",
    joinScriptUrl: "",
    appTarballUrl: "",
    copied: false,
  });
  const [localSlotLock, setLocalSlotLock] = useState<"top" | "fold" | null>(null);
  const form = useForm({ label: "", ttl: "900" });
  const addSlots = usePluginSlots("compute.add_machine");
  const summarySlots = usePluginSlots("compute.machine.summary");
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const view = useAsync(async () => {
    const [m, localHost, allRuns] = await Promise.all([
      client.call("machines.list", {}),
      Api.getLocalHost().catch(() => null),
      client.call("runs.list", {}).catch(() => ({ runs: [] })),
    ]);
    return { machines: m.machines, localHost, runs: allRuns.runs };
  });
  const machines = view.data?.machines ?? [];
  const localHost = view.data?.localHost ?? null;
  const openRuns = (view.data?.runs ?? []).filter(Api.isOpenRun);
  const attachedLocal =
    localHost?.machine && localHost.machine.status !== "retired" ? localHost.machine : null;
  const naturalSlot: "top" | "fold" | null = localHost?.available
    ? attachedLocal
      ? "fold"
      : "top"
    : null;
  const localSlot = localHost?.available ? (localSlotLock ?? naturalSlot) : null;

  const setOpen = (next: boolean) => {
    setOpenState(next);
    if (next) {
      setModalMode(addSlots.length > 0 ? "plugin" : "direct");
    } else {
      form.reset();
      setMint({
        busy: false,
        err: "",
        token: "",
        expiresAt: "",
        label: "",
        joinScriptUrl: "",
        appTarballUrl: "",
        copied: false,
      });
    }
  };

  const onMint = (e: FormEvent) => {
    e.preventDefault();
    const label = form.values.label.trim();
    setMint((m) => ({ ...m, busy: true, err: "" }));
    const ttlSeconds = Math.min(86400, Math.max(60, Number.parseInt(form.values.ttl, 10) || 900));
    void client.call("machines.token_create", { label, ttlSeconds }).then(
      (res) =>
        setMint({
          busy: false,
          err: "",
          token: res.token,
          expiresAt: res.expiresAt,
          label,
          joinScriptUrl: res.joinScriptUrl ?? "",
          appTarballUrl: res.appTarballUrl ?? "",
          copied: false,
        }),
      (er) => setMint((m) => ({ ...m, busy: false, err: Api.errMsg(er) })),
    );
  };

  const executeAction = (machineId: string, action: "machines.drain" | "machines.retire") => {
    setBusyId(machineId);
    setActErr("");
    void client
      .call(action, { machineId })
      .then(
        () => view.reload(),
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusyId(""));
  };

  const handleReverifyRecover = (machineId: string) => {
    if (reverifyBusyId === machineId) return;
    setReverifyBusyId(machineId);
    setActErr("");
    void Api.reverifyMachine(machineId)
      .then(
        () => {
          setMachineNotice((prev) => ({
            ...prev,
            [machineId]: "Reverification queued — refreshing machine probes…",
          }));
          return view.reload();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setReverifyBusyId(""));
  };

  const handlePruneCache = (machineId: string) => {
    if (pruneBusyId === machineId) return;
    setPruneBusyId(machineId);
    setActErr("");
    void Api.pruneMachineRuntimeCache(machineId)
      .then(
        () => {
          setMachineNotice((prev) => ({
            ...prev,
            [machineId]: "Runtime cache prune queued — active images are preserved.",
          }));
          return view.reload();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setPruneBusyId(""));
  };

  const handleCopyFixCmd = (machineId: string, cmd: string) => {
    void M.copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedFixId(machineId);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedFixId(""), 2000);
    });
  };

  const installOpts = {
    joinScriptUrl: mint.joinScriptUrl || undefined,
    appTarballUrl: mint.appTarballUrl || undefined,
  };
  const realJoinCmd = mint.token
    ? buildJoinCommand(
        platform,
        window.location.origin,
        mint.token,
        joinWall,
        mint.label,
        installOpts,
      )
    : "";
  const maskedJoinCmd = mint.token
    ? buildJoinCommand(
        platform,
        window.location.origin,
        M.maskSecret(mint.token),
        joinWall,
        mint.label,
        installOpts,
      )
    : "";

  const copyCmd = () => {
    if (!realJoinCmd) return;
    void M.copyText(realJoinCmd).then((ok) => {
      if (!ok) return;
      setMint((m) => ({ ...m, copied: true }));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(
        () => setMint((m) => ({ ...m, copied: false })),
        2000,
      );
    });
  };

  const [onClose, onRefresh] = [() => setOpen(false), () => void view.reload()];
  const navigate = (h: string) => {
    setOpen(false);
    if (onNavigate) onNavigate(h);
    else goPluginHash(h);
  };
  const slotCtx = (pluginId: string) => ({ client, pluginId, navigate, onClose, onRefresh });
  const onlineMachines = machines.filter((m) => m.status === "online");
  const online = onlineMachines.length;
  const pool: Api.MachineResourceSummary = onlineMachines.reduce(
    (acc, m) => {
      const s = Api.summarizeMachineResources(m.devices);
      return {
        cpuCores: acc.cpuCores + s.cpuCores,
        ramBytes: acc.ramBytes + s.ramBytes,
        gpus: [...acc.gpus, ...s.gpus],
        totalGpuVramBytes: acc.totalGpuVramBytes + s.totalGpuVramBytes,
      };
    },
    { cpuCores: 0, ramBytes: 0, gpus: [] as Api.GpuDeviceSummary[], totalGpuVramBytes: 0 },
  );
  const poolHint = Api.formatMachineResources(pool) || undefined;
  const poolSummary = summarizePoolAllocation(openRuns, pool);

  const filterTabs: M.Tab[] = useMemo(
    () => [
      { id: "all", label: "All", count: machines.length },
      {
        id: "cuda",
        label: "Linux CUDA",
        count: machines.filter((m) => matchesPoolFilter(m, "cuda")).length,
      },
      {
        id: "mlx",
        label: "macOS MLX",
        count: machines.filter((m) => matchesPoolFilter(m, "mlx")).length,
      },
      {
        id: "cpu",
        label: "Local CPU",
        count: machines.filter((m) => matchesPoolFilter(m, "cpu")).length,
      },
    ],
    [machines],
  );

  const filtered = useMemo(
    () => machines.filter((m) => matchesPoolFilter(m, filter) && matchesSearch(m, search)),
    [machines, filter, search],
  );

  const confirmCopy = useMemo(() => {
    if (!pendingAction) return null;
    const { machine, action } = pendingAction;
    const activeJobs = machine.activeJobs?.length ?? 0;
    if (action === "machines.retire") {
      return {
        title: `Retire ${machine.name}?`,
        text:
          activeJobs > 0
            ? `Retiring permanently revokes ${machine.name}'s NATS credentials while ${activeJobs} active ${activeJobs === 1 ? "job is" : "jobs are"} running. To reconnect later, mint a new join token.`
            : `Retiring permanently revokes ${machine.name}'s NATS credentials and removes it from the compute pool. To reconnect later, mint a new join token.`,
        keep: "Keep machine",
        lose: "Retire machine",
      };
    }
    return {
      title: `Drain ${machine.name}?`,
      text:
        activeJobs > 0
          ? `Draining stops new jobs from scheduling on ${machine.name} while letting its ${activeJobs} active ${activeJobs === 1 ? "job" : "jobs"} finish.`
          : `Draining marks ${machine.name} unavailable for new runs until it is brought back online or re-enrolled.`,
      keep: "Cancel",
      lose: "Drain machine",
    };
  }, [pendingAction]);

  const showPluginSlot = addSlots.length > 0 && modalMode === "plugin";

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Compute"
        state={<M.Status tone={online ? "good" : "none"}>{online} online</M.Status>}
        meta={poolHint}
        actions={
          <M.Act look="main" icon={PlusIcon} onClick={() => setOpen(true)}>
            Add machine
          </M.Act>
        }
      />

      <M.WorkbenchSubbar
        tabs={
          <M.Tabs
            bare
            label="Filter machines by compute pool"
            tabs={filterTabs}
            chosen={filter}
            onChoose={(next) => setFilter(next as ComputeFilter)}
          />
        }
        end={
          <div className="relative w-60 max-w-full">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
              aria-hidden="true"
            />
            <P.Input
              type="search"
              aria-label="Filter machines or devices"
              placeholder="Filter machines or devices..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-7.5 w-full bg-background pl-8 text-xs"
            />
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1080px] flex-col gap-5 px-5 py-5">
          {view.loading && !view.data && <M.Loading what="Loading machines" />}
          {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
          {actErr && <M.Wrong said={actErr} />}

          {!view.error && view.data && (
            <>
              {poolSummary && (
                <section
                  aria-label="Pool compute allocation"
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border bg-sidebar px-3.5 py-2.5 text-xs"
                >
                  <span>
                    <span className="font-semibold text-foreground">Reserved:</span>{" "}
                    <span className="font-mono text-soft tabular-nums">{poolSummary.reserved}</span>{" "}
                    <span className="text-quiet">
                      ({poolSummary.runCount}{" "}
                      {poolSummary.runCount === 1 ? "open run" : "open runs"})
                    </span>
                  </span>
                  {poolSummary.available && (
                    <>
                      <span aria-hidden="true" className="text-quiet">
                        ·
                      </span>
                      <span>
                        <span className="font-semibold text-foreground">Available:</span>{" "}
                        <span className="font-mono text-foreground tabular-nums">
                          {poolSummary.available}
                        </span>
                      </span>
                    </>
                  )}
                </section>
              )}

              {localSlot === "top" && localHost && (
                <LocalRunnerCard
                  localHost={localHost}
                  onRefresh={view.reload}
                  onPendingChange={(p) => setLocalSlotLock(p ? (localSlot ?? naturalSlot) : null)}
                />
              )}
              {localSlot === "fold" && localHost && (
                <M.Fold title="Local machine device limits (optional)">
                  <LocalRunnerCard
                    localHost={localHost}
                    onRefresh={view.reload}
                    onPendingChange={(p) => setLocalSlotLock(p ? (localSlot ?? naturalSlot) : null)}
                  />
                </M.Fold>
              )}

              {!machines.length ? (
                <M.Empty
                  art={<Thermy size="medium" />}
                  action={
                    <M.Act look="main" onClick={() => setOpen(true)}>
                      Add machine
                    </M.Act>
                  }
                >
                  No compute machines enrolled yet. Mint a one-time join token to enroll a runner.
                </M.Empty>
              ) : !filtered.length ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-4 py-4 text-sm text-soft">
                  <span>No machines match the current filter.</span>
                  <M.Act
                    look="text"
                    onClick={() => {
                      setFilter("all");
                      setSearch("");
                    }}
                  >
                    Show all machines
                  </M.Act>
                </div>
              ) : (
                <div className="flex flex-col gap-3.5">
                  {filtered.map((m) => {
                    const busy = busyId === m.machineId;
                    const heartbeatAge = Api.formatRelativeAge(m.lastHeartbeatAt);
                    const machineSummary = Api.summarizeMachineResources(m.devices);
                    const capacityParts = formatCardCapacityParts(machineSummary, heartbeatAge);
                    const activeCount = m.activeJobs?.length ?? 0;
                    const machineTone = Api.machineTone(m.status);
                    const cpuDeviceCount = m.devices.filter(
                      (d) => d.kind.toLowerCase() === "cpu",
                    ).length;
                    const deviceProbes = m.deviceProbes ?? [];
                    const failingProbes = deviceProbes.filter((p) => !p.ok);
                    const hasDegradedIssue =
                      m.status !== "retired" &&
                      (failingProbes.length > 0 ||
                        (!m.wallPassed && Boolean(m.wallDetail || m.lastHeartbeatAt)));
                    const fixCmd = hasDegradedIssue
                      ? extractRemediationCommand(m, failingProbes)
                      : null;
                    const artifacts = m.artifacts ?? [];
                    const availableArtifacts = artifacts.filter((a) => a.available);
                    const cacheSummary = formatCacheSummary(m.runtimeCapabilities);
                    const showRuntimeFoot = Boolean(
                      m.runtimeCapabilities || artifacts.length > 0 || machineNotice[m.machineId],
                    );

                    const detailHash = `#/compute/${encodeURIComponent(m.machineId)}`;

                    return (
                      <section
                        key={m.machineId}
                        aria-label={m.name}
                        data-testid={`machine-card-${m.machineId}`}
                        className={`overflow-hidden rounded-md border bg-card ${
                          hasDegradedIssue ? "border-wrong-edge" : "border-border"
                        }`}
                      >
                        <div className="flex flex-col gap-2 border-b bg-surface-header px-4 py-3">
                          {/* Tier 1: Primary header row */}
                          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 sm:items-center">
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5">
                              <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-foreground">
                                <a
                                  href={detailHash}
                                  data-testid={`machine-link-${m.machineId}`}
                                  className="rounded-xs outline-none hover:text-brand-accent hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                  {m.name}
                                </a>
                              </h2>
                              <span
                                className={`inline-flex h-6 flex-none items-center gap-1.5 rounded-sm border px-2 text-xs font-semibold whitespace-nowrap ${M.toneChip[machineTone]}`}
                              >
                                <M.Dot tone={machineTone} className="size-1.5" />
                                {formatMachineStatusLabel(m.status)}
                              </span>
                              <span
                                className={`inline-flex h-6 flex-none items-center gap-0.5 rounded-sm border pr-0.5 pl-2 text-xs font-medium whitespace-nowrap ${
                                  m.wallPassed
                                    ? "border-good-edge bg-good-tint/50 text-good"
                                    : "border-needs-edge bg-needs-tint/60 text-needs"
                                }`}
                              >
                                <span>{m.wallPassed ? "Wall verified" : "Wall unverified"}</span>
                                <WallStatusPopover machine={m} onRefresh={view.reload} />
                              </span>
                              {activeCount > 0 && (
                                <span className="font-mono text-xs font-medium text-working tabular-nums">
                                  {activeCount} active {activeCount === 1 ? "job" : "jobs"}
                                </span>
                              )}
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              <P.Button
                                asChild
                                size="xs"
                                variant="outline"
                                data-testid={`machine-details-btn-${m.machineId}`}
                              >
                                <a href={detailHash} className="gap-1">
                                  <span>Details</span>
                                  <ArrowRightIcon className="size-3" aria-hidden="true" />
                                </a>
                              </P.Button>
                              <P.Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy || m.status === "draining" || m.status === "retired"}
                                onClick={() =>
                                  setPendingAction({ machine: m, action: "machines.drain" })
                                }
                              >
                                Drain
                              </P.Button>
                              <P.Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy || m.status === "retired"}
                                onClick={() =>
                                  setPendingAction({ machine: m, action: "machines.retire" })
                                }
                                className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                              >
                                Retire
                              </P.Button>
                            </div>
                          </div>

                          {/* Tier 2: Quiet capacity summary separated from low-emphasis technical metadata */}
                          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                            {capacityParts.length > 0 ? (
                              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-soft tabular-nums">
                                {capacityParts.map((part, idx) => (
                                  <span key={part} className="inline-flex items-center gap-1.5">
                                    {idx > 0 && (
                                      <span aria-hidden="true" className="text-quiet">
                                        ·
                                      </span>
                                    )}
                                    <span>{part}</span>
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-xs text-quiet">Awaiting hardware report</span>
                            )}

                            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-muted-foreground/75">
                              <MachineIdCopy id={m.machineId} />
                              <span aria-hidden="true">·</span>
                              <span>
                                {m.wallPlugin} {m.wallVersion}
                              </span>
                              {m.transport && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{m.transport}</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Inline per-device-plugin readiness strip */}
                        {deviceProbes.length > 0 && (
                          <div
                            data-testid={`machine-probes-${m.machineId}`}
                            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-sidebar/40 px-4 py-2 text-[11.5px]"
                          >
                            <span className="font-semibold text-quiet">Device probes:</span>
                            {deviceProbes.map((probe) => (
                              <span
                                key={probe.devicePluginId}
                                className={`inline-flex items-center gap-1.5 font-mono ${
                                  probe.ok ? "text-good" : "text-wrong"
                                }`}
                                title={probe.detail || formatDeviceProbeSummary(probe)}
                              >
                                <M.Dot tone={probe.ok ? "good" : "wrong"} className="size-1.5" />
                                <span className="font-semibold">{probe.devicePluginId}</span>
                                <span className="text-soft">{formatDeviceProbeSummary(probe)}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Single inline Callout inside degraded card (zero redundant top-level banner) */}
                        {hasDegradedIssue && (
                          <div className="border-b px-4 py-3">
                            <M.Callout
                              tone="wrong"
                              data-testid={`machine-degraded-alert-${m.machineId}`}
                              eyebrow={
                                failingProbes.length > 0
                                  ? `${failingProbes.length} device ${failingProbes.length === 1 ? "probe" : "probes"} failed`
                                  : "Wall verification failed"
                              }
                              action={
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {fixCmd && (
                                    <P.Button
                                      type="button"
                                      size="xs"
                                      variant="ghost"
                                      onClick={() => handleCopyFixCmd(m.machineId, fixCmd)}
                                      className="h-7 gap-1 px-2 text-xs"
                                    >
                                      {copiedFixId === m.machineId ? (
                                        <>
                                          <CheckIcon
                                            className="size-3 text-good"
                                            aria-hidden="true"
                                          />
                                          Copied
                                        </>
                                      ) : (
                                        <>
                                          <CopyIcon className="size-3" aria-hidden="true" />
                                          Copy fix cmd
                                        </>
                                      )}
                                    </P.Button>
                                  )}
                                  <P.Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    data-testid={`reverify-recover-${m.machineId}`}
                                    disabled={reverifyBusyId === m.machineId}
                                    onClick={() => handleReverifyRecover(m.machineId)}
                                    className="h-7 gap-1 px-2.5 text-xs"
                                  >
                                    <RefreshCwIcon
                                      className={
                                        reverifyBusyId === m.machineId
                                          ? "size-3 animate-spin"
                                          : "size-3"
                                      }
                                      aria-hidden="true"
                                    />
                                    {reverifyBusyId === m.machineId
                                      ? "Reverifying…"
                                      : "Reverify & recover"}
                                  </P.Button>
                                </div>
                              }
                            >
                              <div className="flex flex-col gap-1 text-xs text-wrong">
                                {!m.wallPassed && m.wallDetail && <div>{m.wallDetail}</div>}
                                {failingProbes.map((p) => (
                                  <div key={p.devicePluginId}>
                                    <strong className="font-mono font-semibold">
                                      {p.devicePluginId}:
                                    </strong>{" "}
                                    {formatDeviceProbeSummary(p)}
                                  </div>
                                ))}
                              </div>
                            </M.Callout>
                          </div>
                        )}

                        {/* Tier 3: Clean device rows */}
                        {m.devices.length > 0 ? (
                          <div className="divide-y">
                            {m.devices.map((d) => {
                              const tel = m.telemetry?.find((t) => t.id === d.id);
                              const isGpu =
                                d.kind.toLowerCase() !== "cpu" ||
                                Boolean(d.capabilities?.includes("gpu"));
                              const stripTrailingCores =
                                !isGpu && cpuDeviceCount === 1 && machineSummary.cpuCores > 0;
                              const modelName = formatDeviceModelName(d, stripTrailingCores);
                              const memSpec = formatDeviceMemorySpec(
                                tel?.memoryUsedBytes,
                                d.memoryBytes,
                                isGpu,
                              );
                              const extraCoresSpec =
                                !isGpu &&
                                cpuDeviceCount > 1 &&
                                d.cpuCores &&
                                d.cpuCores > 0 &&
                                !/\bcores?\b/i.test(modelName)
                                  ? `${d.cpuCores} ${d.cpuCores === 1 ? "core" : "cores"}`
                                  : "";
                              const capsSpec = formatDeviceCapabilities(d);
                              const probe = matchDeviceProbe(d, deviceProbes);
                              const probeSummary = probe ? formatDeviceProbeSummary(probe) : "";
                              const specParts = [memSpec, extraCoresSpec, capsSpec].filter(Boolean);
                              const deviceBusy = tel?.drained === false || activeCount > 0;

                              return (
                                <div
                                  key={d.id}
                                  className="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                                >
                                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span className="inline-flex h-5 flex-none items-center rounded-sm border border-border bg-sidebar px-1.5 font-mono text-[10.5px] font-semibold tracking-wide text-soft uppercase">
                                        {d.kind}
                                      </span>
                                      <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                                        {modelName}
                                      </span>
                                    </div>
                                    {specParts.length > 0 && (
                                      <div className="truncate font-mono text-xs text-quiet tabular-nums">
                                        {specParts.join(" · ")}
                                      </div>
                                    )}
                                    {probe && probeSummary && (
                                      <div
                                        className={`inline-flex items-center gap-1.5 truncate font-mono text-[11px] ${
                                          probe.ok ? "text-good" : "text-wrong"
                                        }`}
                                      >
                                        <M.Dot
                                          tone={probe.ok ? "good" : "wrong"}
                                          className="size-1.5"
                                        />
                                        <span className="truncate">{probeSummary}</span>
                                      </div>
                                    )}
                                  </div>

                                  <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
                                    {tel?.utilizationPct !== undefined && (
                                      <M.UtilBar
                                        pct={tel.utilizationPct}
                                        tone={
                                          m.status === "draining"
                                            ? "needs"
                                            : deviceBusy
                                              ? "working"
                                              : "good"
                                        }
                                      />
                                    )}
                                    {tel?.temperatureC !== undefined && (
                                      <span className="w-10 text-right font-mono text-xs text-quiet tabular-nums">
                                        {Math.round(tel.temperatureC)}°C
                                      </span>
                                    )}
                                    <span className="flex min-w-[68px] justify-end">
                                      {m.status === "retired" ? (
                                        <M.Status tone="none">Retired</M.Status>
                                      ) : m.status === "offline" ? (
                                        <M.Status tone="wrong">Offline</M.Status>
                                      ) : m.status === "draining" ? (
                                        <M.Status tone="needs">Draining</M.Status>
                                      ) : deviceBusy ? (
                                        <M.Status tone="working">Busy</M.Status>
                                      ) : (
                                        <M.Status tone="good">Ready</M.Status>
                                      )}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="px-4 py-3 text-xs text-quiet">
                            No hardware devices reported yet.
                          </div>
                        )}

                        {/* Compact Artifacts & Runtime Cache footer line */}
                        {showRuntimeFoot && (
                          <div
                            data-testid={`machine-runtime-foot-${m.machineId}`}
                            className="flex flex-wrap items-center justify-between gap-2 border-t bg-sidebar/50 px-4 py-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] text-soft tabular-nums">
                              <span
                                title={
                                  availableArtifacts.length > 0
                                    ? availableArtifacts.map((a) => a.name).join(", ")
                                    : "No logical artifacts registered in runner.json"
                                }
                              >
                                Artifacts ({availableArtifacts.length})
                                {availableArtifacts.length > 0 && (
                                  <span className="ml-1.5 text-quiet">
                                    {availableArtifacts
                                      .slice(0, 2)
                                      .map((a) => a.name)
                                      .join(", ")}
                                    {availableArtifacts.length > 2
                                      ? ` +${availableArtifacts.length - 2}`
                                      : ""}
                                  </span>
                                )}
                              </span>
                              {cacheSummary && (
                                <>
                                  <span aria-hidden="true" className="text-quiet">
                                    ·
                                  </span>
                                  <span>Cache ({cacheSummary})</span>
                                </>
                              )}
                              {m.runtimeCapabilities?.containerEngine &&
                                m.runtimeCapabilities.containerEngine !== "none" && (
                                  <>
                                    <span aria-hidden="true" className="text-quiet">
                                      ·
                                    </span>
                                    <span className="text-quiet">
                                      {m.runtimeCapabilities.containerEngine}
                                    </span>
                                  </>
                                )}
                              {machineNotice[m.machineId] && (
                                <>
                                  <span aria-hidden="true" className="text-quiet">
                                    ·
                                  </span>
                                  <span className="font-sans text-good">
                                    {machineNotice[m.machineId]}
                                  </span>
                                </>
                              )}
                            </div>

                            {m.runtimeCapabilities?.containerEngine &&
                              m.runtimeCapabilities.containerEngine !== "none" && (
                                <P.Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  data-testid={`prune-cache-${m.machineId}`}
                                  disabled={
                                    pruneBusyId === m.machineId ||
                                    m.status === "offline" ||
                                    m.status === "retired"
                                  }
                                  onClick={() => handlePruneCache(m.machineId)}
                                  className="h-6.5 px-2 text-[11.5px]"
                                >
                                  {pruneBusyId === m.machineId ? "Pruning…" : "Prune cache"}
                                </P.Button>
                              )}
                          </div>
                        )}
                        {/* Compact 1-line plugin summary slot (0 DOM nodes when no plugins registered) */}
                        {summarySlots.length > 0 && (
                          <div
                            data-testid={`machine-plugin-summary-${m.machineId}`}
                            className="flex flex-col divide-y border-t bg-sidebar/30 px-4 text-xs"
                          >
                            {summarySlots.map((slot) => (
                              <div key={slot.id} className="py-1.5">
                                <PluginErrorBoundary pluginName={slot.pluginName}>
                                  {slot.render({
                                    client,
                                    pluginId: slot.id,
                                    machine: m,
                                    navigate,
                                    onRefresh,
                                  })}
                                </PluginErrorBoundary>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <M.ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title="Add compute machine"
        description="Enroll a Linux, macOS, or CLI runner with a one-time join token."
      >
        <div className="flex min-w-0 flex-col gap-4">
          {addSlots.length > 0 && (
            <M.Segmented
              label="Enrollment mode"
              options={[
                { value: "plugin", label: addSlots[0]?.label ?? "P2P Pairing" },
                { value: "direct", label: "Direct Token Join" },
              ]}
              chosen={modalMode}
              onChoose={(next) => setModalMode(next)}
            />
          )}

          {showPluginSlot ? (
            <div className="flex min-w-0 flex-col gap-4">
              {addSlots.map((s) => (
                <div key={s.id} className="min-w-0">
                  {s.render(slotCtx(s.id))}
                </div>
              ))}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1">
                  <span className="text-xs font-semibold text-foreground">
                    Target host platform
                  </span>
                  <P.Popover>
                    <P.PopoverTrigger asChild>
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="About target host platform options"
                        className="size-5 rounded-xs text-quiet hover:text-foreground"
                      >
                        <HelpCircleIcon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </P.PopoverTrigger>
                    <P.PopoverContent
                      align="start"
                      className="w-80 space-y-2 p-3 text-xs leading-relaxed"
                    >
                      <p className="font-semibold text-foreground">How these 3 options differ</p>
                      <dl className="space-y-2 text-soft">
                        <div>
                          <dt className="font-medium text-foreground">Linux (systemd)</dt>
                          <dd>
                            Runs{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">join.sh</code>{" "}
                            via{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              curl | sudo sh
                            </code>{" "}
                            — installs Thermite if missing (skips if installed), sets container or
                            host isolation, and configures the{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">systemd</code>{" "}
                            service.
                          </dd>
                        </div>
                        <div>
                          <dt className="font-medium text-foreground">macOS MLX (launchd)</dt>
                          <dd>
                            Runs{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">join.sh</code>{" "}
                            without{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">sudo</code>,
                            installs Thermite if missing (skips if installed), pins{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              --wall host
                            </code>{" "}
                            for native Metal / MLX GPUs, and registers a{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">launchd</code>{" "}
                            agent.
                          </dd>
                        </div>
                        <div>
                          <dt className="font-medium text-foreground">CLI Join</dt>
                          <dd>
                            Direct{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              thermite join
                            </code>{" "}
                            command when the Thermite CLI is already installed on the machine.
                            Append{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              --skip-service
                            </code>{" "}
                            for foreground runs.
                          </dd>
                        </div>
                      </dl>
                      <p className="border-t pt-2 text-[11px] text-quiet">
                        All three mint the same one-time join token — this only changes the
                        generated command template.
                      </p>
                    </P.PopoverContent>
                  </P.Popover>
                </div>
                <M.Segmented
                  label="Target host platform"
                  options={PLATFORM_OPTIONS}
                  chosen={platform}
                  onChoose={setPlatform}
                />
              </div>

              {platform === "linux" && (
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${id}-wall`} className="text-xs font-semibold text-foreground">
                    Runner isolation wall
                  </label>
                  <M.Select
                    id={`${id}-wall`}
                    value={joinWall}
                    onChange={(e) => setJoinWall(e.target.value as JoinWall)}
                    className="max-w-none"
                  >
                    <P.NativeSelectOption value="container">
                      container (rootless Podman / Docker)
                    </P.NativeSelectOption>
                    <P.NativeSelectOption value="host">
                      host (OS-level isolation)
                    </P.NativeSelectOption>
                  </M.Select>
                </div>
              )}

              {!mint.token ? (
                <M.Form onSubmit={onMint}>
                  <FieldInput
                    f={form.bind(
                      "label",
                      "Machine label",
                      "Friendly name shown in Compute and run logs (for example v100-01).",
                    )}
                    req
                    ph={platform === "macos" ? "mac-studio-m4" : "gpu-node-01"}
                  />
                  <FieldInput
                    f={form.bind(
                      "ttl",
                      "Token TTL (seconds)",
                      "How long this one-time join token stays valid before expiring (60 to 86400 seconds; default 900s = 15 min). Does not affect the runner after it joins.",
                    )}
                    num
                  />
                  {mint.err && <M.FormError>{mint.err}</M.FormError>}
                  <M.Acts>
                    <M.Act type="button" onClick={() => setOpen(false)}>
                      Cancel
                    </M.Act>
                    <M.Act look="main" type="submit" disabled={mint.busy}>
                      {mint.busy ? "Minting..." : "Mint join token"}
                    </M.Act>
                  </M.Acts>
                </M.Form>
              ) : (
                <div className="flex min-w-0 flex-col gap-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">
                      One-time join token (copy-only)
                    </span>
                    {mint.expiresAt && (
                      <span className="font-mono text-quiet tabular-nums">
                        Expires {mint.expiresAt}
                      </span>
                    )}
                  </div>
                  <M.SecretValue
                    value={mint.token}
                    label="join token"
                    className="w-full justify-between py-1.5"
                  />
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      Run on the target machine
                    </span>
                    <code className="block max-w-full overflow-x-auto rounded-md border bg-sidebar px-3 py-2.5 font-mono text-xs leading-relaxed wrap-anywhere text-foreground">
                      {maskedJoinCmd}
                    </code>
                    <p className="text-xs text-quiet">
                      {platform === "linux"
                        ? "Installs the thin Thermite runner if missing (skips if installed), verifies hardware and isolation, and joins via systemd."
                        : platform === "macos"
                          ? "Installs the thin Thermite runner if missing (skips if installed), probes Apple Silicon Metal/MLX, and registers launchd."
                          : "Connects using an already-installed Thermite CLI. Append --skip-service for foreground runs."}
                    </p>
                  </div>
                  <M.Acts>
                    <M.Act
                      type="button"
                      icon={mint.copied ? CheckIcon : CopyIcon}
                      onClick={copyCmd}
                    >
                      {mint.copied ? "Command copied" : "Copy join command"}
                    </M.Act>
                    <M.Act look="main" type="button" onClick={() => setOpen(false)}>
                      Done
                    </M.Act>
                  </M.Acts>
                </div>
              )}
            </>
          )}
        </div>
      </M.ResponsiveDialog>

      <M.Confirm
        open={pendingAction !== null}
        onOpenChange={(next) => {
          if (!next) setPendingAction(null);
        }}
        title={confirmCopy?.title ?? ""}
        text={confirmCopy?.text ?? ""}
        keep={confirmCopy?.keep ?? "Cancel"}
        lose={confirmCopy?.lose ?? "Confirm"}
        onLose={() => {
          if (pendingAction) {
            executeAction(pendingAction.machine.machineId, pendingAction.action);
          }
        }}
      />
    </M.Workbench>
  );
}
