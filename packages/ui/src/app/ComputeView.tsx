import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { CheckIcon, CopyIcon, PlusIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";
import { LocalRunnerCard } from "./LocalRunnerCard.tsx";
import { goPluginHash, usePluginSlots } from "./plugin-bridge.ts";
import { FieldInput, Row, Rows, useAsync, useForm } from "./ui.tsx";

function formatDedicatedSummary(
  runs: readonly Api.RunSummary[],
  pool: Api.MachineResourceSummary,
): string {
  let cpuCores = 0;
  let memoryMb = 0;
  let gpuCount = 0;
  let gpuMemoryMb = 0;
  for (const r of runs) {
    const res = r.resources;
    if (!res) continue;
    if (res.cpuCores && res.cpuCores > 0) cpuCores += res.cpuCores;
    if (res.memoryMb && res.memoryMb > 0) memoryMb += res.memoryMb;
    if (res.gpuCount && res.gpuCount > 0) gpuCount += res.gpuCount;
    if (res.gpuMemoryMb && res.gpuMemoryMb > 0) gpuMemoryMb += res.gpuMemoryMb;
  }

  const parts: string[] = [];
  if (cpuCores > 0 || pool.cpuCores > 0) {
    const used = Number.isInteger(cpuCores) ? cpuCores : Number(cpuCores.toFixed(1));
    parts.push(
      pool.cpuCores > 0
        ? `${used} / ${pool.cpuCores} CPU cores`
        : `${used} ${used === 1 ? "CPU core" : "CPU cores"}`,
    );
  }
  if (memoryMb > 0 || pool.ramBytes > 0) {
    const usedRam = memoryMb > 0 ? Api.formatMemoryMb(memoryMb) : "0 MiB";
    parts.push(
      pool.ramBytes > 0 ? `${usedRam} / ${Api.formatBytes(pool.ramBytes)} RAM` : `${usedRam} RAM`,
    );
  }
  if (gpuCount > 0 || pool.gpus.length > 0) {
    const base =
      pool.gpus.length > 0
        ? `${gpuCount} / ${pool.gpus.length} ${pool.gpus.length === 1 ? "GPU" : "GPUs"}`
        : `${gpuCount} ${gpuCount === 1 ? "GPU" : "GPUs"}`;
    if (gpuMemoryMb > 0) {
      const usedVram = Api.formatMemoryMb(gpuMemoryMb);
      const totalVram =
        pool.totalGpuVramBytes > 0 ? Api.formatMemoryMb(pool.totalGpuVramBytes / 1024 ** 2) : "";
      parts.push(
        totalVram ? `${base} (${usedVram} / ${totalVram} VRAM)` : `${base} (${usedVram} VRAM)`,
      );
    } else {
      parts.push(base);
    }
  }
  return parts.join(" · ");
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
    const [m, localHost, activeRuns] = await Promise.all([
      client.call("machines.list", {}),
      Api.getLocalHost().catch(() => null),
      client.call("runs.list", { status: "running" }).catch(() => ({ runs: [] })),
    ]);
    return { machines: m.machines, localHost, activeRuns: activeRuns.runs };
  });
  const machines = view.data?.machines ?? [];
  const localHost = view.data?.localHost ?? null;
  const activeRuns = view.data?.activeRuns ?? [];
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
  const allocatedRuns = activeRuns.filter((r) =>
    Boolean(Api.formatResourceAllocation(r.resources)),
  );
  const dedicatedSummary = allocatedRuns.length ? formatDedicatedSummary(allocatedRuns, pool) : "";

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
            {dedicatedSummary && (
              <section
                aria-label="Dedicated pool allocation"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-sidebar px-3.5 py-2.5 text-xs"
              >
                <span className="font-semibold text-foreground">
                  Dedicated ({allocatedRuns.length} running{" "}
                  {allocatedRuns.length === 1 ? "run" : "runs"})
                </span>
                <span className="font-mono text-soft tabular-nums">{dedicatedSummary}</span>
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
                      badges={<M.Chip tone={wall[0]}>{wall[1]}</M.Chip>}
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
