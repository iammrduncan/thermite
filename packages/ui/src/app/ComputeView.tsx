import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { CheckIcon, CopyIcon, HelpCircleIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";
import { LocalRunnerCard } from "./LocalRunnerCard.tsx";
import { goPluginHash, usePluginSlots } from "./plugin-bridge.ts";
import { FieldInput, Row, Rows, useAsync, useForm } from "./ui.tsx";

const REVERIFY_POLL_MS = 1500;
const REVERIFY_TIMEOUT_MS = 10_000;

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
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");
  const [open, setOpenState] = useState(false);
  const [mint, setMint] = useState({ busy: false, err: "", token: "", copied: false });
  const [localSlotLock, setLocalSlotLock] = useState<"top" | "fold" | null>(null);
  const form = useForm({ label: "", ttl: "900" });
  const addSlots = usePluginSlots("compute.add_machine");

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
    if (!next) {
      form.reset();
      setMint({ busy: false, err: "", token: "", copied: false });
    }
  };

  const onMint = (e: FormEvent) => {
    e.preventDefault();
    setMint((m) => ({ ...m, busy: true, err: "" }));
    const ttlSeconds = Math.min(86400, Math.max(60, Number.parseInt(form.values.ttl, 10) || 900));
    void client.call("machines.token_create", { label: form.values.label.trim(), ttlSeconds }).then(
      (res) => setMint({ busy: false, err: "", token: res.token, copied: false }),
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

  const copyCmd = () =>
    void M.copyText(`thermite join ${window.location.origin} --token ${mint.token}`).then((ok) => {
      if (!ok) return;
      setMint((m) => ({ ...m, copied: true }));
      setTimeout(() => setMint((m) => ({ ...m, copied: false })), 2000);
    });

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

  return (
    <M.Screen
      kind="list"
      title="Compute"
      state={<M.Chip tone={online ? "good" : "none"}>{online} online</M.Chip>}
      actions={
        machines.length > 0 ? (
          <M.Act look="main" icon={PlusIcon} onClick={() => setOpen(true)}>
            Add machine
          </M.Act>
        ) : undefined
      }
      sentence="Enrolled runner machines, their verified isolation walls, and probed devices."
    >
      {view.loading && !view.data && <M.Loading what="Loading machines" />}
      {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
      {actErr && <M.Wrong said={actErr} />}

      {!view.error && view.data && (
        <>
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
          <M.Section title="Machines" count={machines.length} hint={poolHint}>
            {poolSummary && (
              <section
                aria-label="Pool compute allocation"
                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-sidebar px-3.5 py-2.5 text-xs"
              >
                <span>
                  <span className="font-semibold text-foreground">Reserved:</span>{" "}
                  <span className="font-mono text-soft tabular-nums">{poolSummary.reserved}</span>{" "}
                  <span className="text-quiet">
                    ({poolSummary.runCount} {poolSummary.runCount === 1 ? "open run" : "open runs"})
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
            ) : (
              <Rows>
                {machines.map((m) => {
                  const busy = busyId === m.machineId;
                  const wall: [M.Tone, string] = m.wallPassed
                    ? ["good", "Wall verified"]
                    : ["needs", "Wall unverified"];
                  const resourceSummary = Api.formatMachineResources(
                    Api.summarizeMachineResources(m.devices),
                  );
                  return (
                    <Row
                      key={m.machineId}
                      title={m.name}
                      chip={[Api.machineTone(m.status), m.status]}
                      badges={
                        <span className="inline-flex items-center gap-1">
                          <M.Chip tone={wall[0]}>{wall[1]}</M.Chip>
                          <WallStatusPopover machine={m} onRefresh={view.reload} />
                        </span>
                      }
                      meta={
                        <>
                          {resourceSummary && (
                            <span className="font-mono text-soft tabular-nums">
                              {resourceSummary}
                            </span>
                          )}
                          <M.CopyId id={m.machineId} label="machine ID" />
                          <span>
                            {m.wallPlugin} {m.wallVersion}
                          </span>
                          {m.transport && (
                            <span className="inline-flex items-center gap-1.5 text-soft">
                              <M.Dot tone={Api.machineTone(m.status)} className="size-1.5" />
                              {m.transport}
                            </span>
                          )}
                        </>
                      }
                      actions={
                        <>
                          <M.Act
                            disabled={busy || m.status === "draining" || m.status === "retired"}
                            onClick={mutate(m.machineId, "machines.drain")}
                          >
                            Drain
                          </M.Act>
                          <M.Act
                            look="red"
                            disabled={busy || m.status === "retired"}
                            onClick={mutate(m.machineId, "machines.retire")}
                          >
                            Retire
                          </M.Act>
                        </>
                      }
                      extra={
                        m.devices.length > 0 && (
                          <ul className="ml-4 flex flex-col gap-1.5 border-l pl-3">
                            {m.devices.map((d) => (
                              <li
                                key={d.id}
                                className="flex flex-wrap items-center gap-2 text-xs text-soft"
                              >
                                <P.Badge variant="outline">{d.kind}</P.Badge>
                                <span className="font-semibold text-foreground">{d.name}</span>
                                {d.kind === "cpu" &&
                                d.cpuCores &&
                                d.cpuCores > 0 &&
                                !/\bcores?\b/i.test(d.name) ? (
                                  <span className="font-mono text-quiet tabular-nums">
                                    {d.cpuCores} {d.cpuCores === 1 ? "core" : "cores"}
                                  </span>
                                ) : null}
                                {d.memoryBytes ? (
                                  <span className="font-mono text-quiet tabular-nums">
                                    {Api.formatBytes(d.memoryBytes)}
                                  </span>
                                ) : null}
                                {d.capabilities?.length ? (
                                  <span className="text-quiet">{d.capabilities.join(", ")}</span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        )
                      }
                    />
                  );
                })}
              </Rows>
            )}
          </M.Section>
        </>
      )}

      <M.ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title="Add compute machine"
        description="Mint a one-time join token to enroll a runner with this Control server."
      >
        {addSlots.length > 0 ? (
          <div className="flex flex-col gap-4">
            {addSlots.map((s) => (
              <div key={s.id}>{s.render(slotCtx(s.id))}</div>
            ))}
          </div>
        ) : !mint.token ? (
          <M.Form onSubmit={onMint}>
            <FieldInput f={form.bind("label", "Machine label")} req ph="gpu-node-01" />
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
          <div className="flex flex-col gap-4">
            <p className="text-sm text-soft">
              Copy this token now. It is shown once and cleared as soon as this dialog closes.
            </p>
            <M.SecretValue value={mint.token} label="join token" />
            <code className="overflow-x-auto rounded-md border bg-sidebar px-3 py-2 font-mono text-xs text-foreground">
              thermite join {window.location.origin} --token {M.maskSecret(mint.token)}
            </code>
            <M.Acts>
              <M.Act type="button" icon={mint.copied ? CheckIcon : CopyIcon} onClick={copyCmd}>
                {mint.copied ? "Command copied" : "Copy join command"}
              </M.Act>
              <M.Act look="main" type="button" onClick={() => setOpen(false)}>
                Done
              </M.Act>
            </M.Acts>
          </div>
        )}
      </M.ResponsiveDialog>
    </M.Screen>
  );
}
