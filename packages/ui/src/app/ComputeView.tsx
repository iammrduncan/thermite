import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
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
import { goPluginHash, usePluginSlots } from "./plugin-bridge.ts";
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

function buildJoinCommand(
  platform: JoinPlatform,
  origin: string,
  token: string,
  wall: JoinWall,
  label: string,
): string {
  const safeName = label.trim() ? ` --name ${label.trim()}` : "";
  if (platform === "linux") {
    return `sudo thermite join ${origin} --token ${token} --wall ${wall}${safeName}`;
  }
  if (platform === "macos") {
    return `thermite join ${origin} --token ${token} --wall host${safeName}`;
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
    let claimed = false;
    if (typeof res.cpuCores === "number" && Number.isFinite(res.cpuCores) && res.cpuCores > 0) {
      cpuCores += res.cpuCores;
      claimed = true;
    }
    if (typeof res.memoryMb === "number" && Number.isFinite(res.memoryMb) && res.memoryMb > 0) {
      memoryMb += res.memoryMb;
      claimed = true;
    }
    if (typeof res.gpuCount === "number" && Number.isFinite(res.gpuCount) && res.gpuCount > 0) {
      gpuCount += res.gpuCount;
      claimed = true;
    }
    if (
      typeof res.gpuMemoryMb === "number" &&
      Number.isFinite(res.gpuMemoryMb) &&
      res.gpuMemoryMb > 0
    ) {
      gpuMemoryMb += res.gpuMemoryMb;
      claimed = true;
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

function proofDigestPrefix(digest: string): string {
  const limit = digest.startsWith("sha256:") ? 19 : 12;
  return digest.length > limit ? `${digest.slice(0, limit)}…` : digest;
}

function WallStatusPopover({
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
          .catch(() => {})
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
          className="text-quiet hover:text-foreground"
        >
          <HelpCircleIcon className="size-3.5" aria-hidden="true" />
        </P.Button>
      </P.PopoverTrigger>
      <P.PopoverContent align="start" className="w-96 max-w-[calc(100vw-2rem)] gap-3 p-3.5 text-xs">
        <P.PopoverHeader>
          <P.PopoverTitle className="text-xs font-semibold text-foreground">
            Wall verification
          </P.PopoverTitle>
        </P.PopoverHeader>

        {machine.wallPassed ? (
          <div className="flex flex-col gap-1 rounded-md border border-border bg-good-tint px-2.5 py-2">
            <div className="flex items-center gap-1.5 font-medium text-good">
              <M.Dot tone="good" className="size-1.5 shrink-0" />
              <span>Wall self-test passed</span>
            </div>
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
        ) : (
          <div className="flex flex-col gap-1 rounded-md border border-needs-edge bg-needs-card px-2.5 py-2 text-needs">
            <p className="leading-relaxed">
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

export function ComputeView({ client }: { client: ThermiteClient }) {
  const id = useId();
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");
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
    copied: false,
  });
  const [localSlotLock, setLocalSlotLock] = useState<"top" | "fold" | null>(null);
  const form = useForm({ label: "", ttl: "900" });
  const addSlots = usePluginSlots("compute.add_machine");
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
      setMint({ busy: false, err: "", token: "", expiresAt: "", label: "", copied: false });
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
          copied: false,
        }),
      (er) => setMint((m) => ({ ...m, busy: false, err: Api.errMsg(er) })),
    );
  };

  const mutate = (machineId: string, action: "machines.drain" | "machines.retire") => () => {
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

  const realJoinCmd = mint.token
    ? buildJoinCommand(platform, window.location.origin, mint.token, joinWall, mint.label)
    : "";
  const maskedJoinCmd = mint.token
    ? buildJoinCommand(
        platform,
        window.location.origin,
        M.maskSecret(mint.token),
        joinWall,
        mint.label,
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
    goPluginHash(h);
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
                    const resourceSummary = Api.formatMachineResources(
                      Api.summarizeMachineResources(m.devices),
                    );
                    const activeCount = m.activeJobs?.length ?? 0;

                    return (
                      <section
                        key={m.machineId}
                        aria-label={m.name}
                        className="overflow-hidden rounded-md border bg-card"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-sidebar/50 px-4 py-3">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                              <strong className="font-mono text-sm font-semibold text-foreground">
                                {m.name}
                              </strong>
                              <M.Status tone={Api.machineTone(m.status)}>{m.status}</M.Status>
                              <span className="inline-flex items-center gap-0.5">
                                <M.Status tone={m.wallPassed ? "good" : "needs"}>
                                  {m.wallPassed ? "Wall verified" : "Wall unverified"}
                                </M.Status>
                                <WallStatusPopover machine={m} onRefresh={view.reload} />
                              </span>
                              {activeCount > 0 && (
                                <span className="font-mono text-xs text-working tabular-nums">
                                  · {activeCount} active {activeCount === 1 ? "job" : "jobs"}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs text-quiet">
                              <span>
                                {m.wallPlugin} {m.wallVersion}
                              </span>
                              {m.transport && <span>· {m.transport}</span>}
                              {heartbeatAge && <span>· hb {heartbeatAge}</span>}
                              {resourceSummary && (
                                <span className="text-soft tabular-nums">· {resourceSummary}</span>
                              )}
                              <M.CopyId id={m.machineId} label="machine ID" />
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <P.Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy || m.status === "draining" || m.status === "retired"}
                              onClick={mutate(m.machineId, "machines.drain")}
                            >
                              Drain
                            </P.Button>
                            <P.Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy || m.status === "retired"}
                              onClick={mutate(m.machineId, "machines.retire")}
                              className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                            >
                              Retire
                            </P.Button>
                          </div>
                        </div>

                        {m.devices.length > 0 ? (
                          <div className="divide-y">
                            {m.devices.map((d) => {
                              const tel = m.telemetry?.find((t) => t.id === d.id);
                              const showCores =
                                d.kind === "cpu" &&
                                d.cpuCores &&
                                d.cpuCores > 0 &&
                                !/\bcores?\b/i.test(d.name);
                              return (
                                <div
                                  key={d.id}
                                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                                >
                                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <P.Badge
                                        variant="outline"
                                        className="font-mono text-[11px] uppercase"
                                      >
                                        {d.kind}
                                      </P.Badge>
                                      <span className="text-[13.5px] font-semibold text-foreground">
                                        <span className="font-mono font-normal text-quiet">
                                          {m.name} &gt;
                                        </span>{" "}
                                        {d.name}
                                      </span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-quiet">
                                      {showCores && (
                                        <span className="font-mono tabular-nums">
                                          {d.cpuCores} {d.cpuCores === 1 ? "core" : "cores"}
                                        </span>
                                      )}
                                      {d.memoryBytes ? (
                                        <span className="font-mono tabular-nums">
                                          {Api.formatBytes(d.memoryBytes)}
                                        </span>
                                      ) : null}
                                      {tel?.memoryUsedBytes ? (
                                        <span className="font-mono tabular-nums">
                                          {Api.formatBytes(tel.memoryUsedBytes)} used
                                        </span>
                                      ) : null}
                                      {d.capabilities?.length ? (
                                        <span>{d.capabilities.join(", ")}</span>
                                      ) : null}
                                      {activeCount > 0 ? (
                                        <span className="text-working">
                                          Running {activeCount} {activeCount === 1 ? "job" : "jobs"}
                                        </span>
                                      ) : tel?.drained === false ? (
                                        <span className="text-working">Device busy</span>
                                      ) : m.status === "draining" ? (
                                        <span className="text-needs">Machine draining</span>
                                      ) : m.status === "online" ? (
                                        <span>Idle · ready for allocation</span>
                                      ) : null}
                                    </div>
                                  </div>

                                  <div className="flex shrink-0 items-center gap-3">
                                    {tel?.utilizationPct !== undefined && (
                                      <M.UtilBar
                                        pct={tel.utilizationPct}
                                        tone={
                                          m.status === "draining"
                                            ? "needs"
                                            : tel.drained === false || activeCount > 0
                                              ? "working"
                                              : "good"
                                        }
                                      />
                                    )}
                                    {tel?.temperatureC !== undefined && (
                                      <span className="w-11 text-right font-mono text-xs text-quiet tabular-nums">
                                        {Math.round(tel.temperatureC)}°C
                                      </span>
                                    )}
                                    {m.status === "draining" ? (
                                      <M.Status tone="needs">Draining</M.Status>
                                    ) : tel?.drained === false ? (
                                      <M.Status tone="working">Busy</M.Status>
                                    ) : tel?.utilizationPct === undefined &&
                                      tel?.temperatureC === undefined ? (
                                      <span className="font-mono text-xs text-quiet">
                                        {m.status === "online"
                                          ? activeCount > 0
                                            ? `${activeCount} active`
                                            : "Ready"
                                          : m.status}
                                      </span>
                                    ) : (
                                      <M.Status tone="good">Ready</M.Status>
                                    )}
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
        <div className="flex flex-col gap-4">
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
            <div className="flex flex-col gap-4">
              {addSlots.map((s) => (
                <div key={s.id}>{s.render(slotCtx(s.id))}</div>
              ))}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-foreground">Target host platform</span>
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
                    f={form.bind("label", "Machine label")}
                    req
                    ph={platform === "macos" ? "mac-studio-m4" : "gpu-node-01"}
                  />
                  <FieldInput
                    f={form.bind("ttl", "Token TTL (seconds)", "Between 60 and 86400 seconds.")}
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
                <div className="flex flex-col gap-3.5">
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
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      Run on the target machine
                    </span>
                    <code className="overflow-x-auto rounded-md border bg-sidebar px-3 py-2.5 font-mono text-xs leading-relaxed break-all text-foreground">
                      {maskedJoinCmd}
                    </code>
                    <p className="text-xs text-quiet">
                      {platform === "linux"
                        ? "Installs and starts the systemd runner service after verifying hardware and isolation."
                        : platform === "macos"
                          ? "Probes Apple Silicon devices and registers the launchd runner agent."
                          : "Connects using the installed Thermite CLI. Append --skip-service for foreground runs."}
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
    </M.Workbench>
  );
}
