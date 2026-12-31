import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { useEffect, useId, useRef, useState } from "react";
import * as Api from "./api.ts";

const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 45_000;

export type LocalWallMode = "container" | "host";

type PollState = {
  prevMachineId: string | null;
  requestedWall: LocalWallMode;
  deadline: number;
  tick: number;
};

export function wallModeFromPlugin(wallPlugin?: string | null): LocalWallMode | null {
  const normalized = wallPlugin?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "wall-container" || normalized === "container") return "container";
  if (normalized === "wall-host" || normalized === "host") return "host";
  return null;
}

export function resolveDefaultLocalWall(
  machine: Pick<Api.MachineSummary, "wallPlugin"> | null | undefined,
  host: Pick<Api.LocalHostInfo, "wallMode" | "containerEngine"> | null | undefined,
): LocalWallMode {
  const fromMachine = wallModeFromPlugin(machine?.wallPlugin);
  if (fromMachine) return fromMachine;
  if (host?.containerEngine) return "container";
  if (host?.wallMode === "container") return "container";
  return "host";
}

function buildInitialSelection(
  devices: readonly Api.DeviceInfo[],
  allowedDevices: readonly string[] | null,
): Set<string> {
  if (allowedDevices === null) return new Set(devices.map((d) => d.id));
  const allow = new Set(allowedDevices);
  return new Set(devices.filter((d) => allow.has(d.id)).map((d) => d.id));
}

export function LocalRunnerCard({
  localHost,
  onRefresh,
  onPendingChange,
  bare = false,
  onClose,
}: {
  localHost: Api.LocalHostStatus | null;
  onRefresh: () => Promise<unknown>;
  onPendingChange?: (pending: boolean) => void;
  /** Omit outer card chrome when rendered inside a dialog or flat hairline strip. */
  bare?: boolean;
  /** Optional close handler when hosted inside a dialog. */
  onClose?: () => void;
}) {
  const idPrefix = useId();
  const host = localHost?.available ? (localHost.host ?? null) : null;
  const devices = host?.devices ?? [];
  const allowedDevices = localHost?.allowedDevices ?? null;
  const machine =
    localHost?.machine && localHost.machine.status !== "retired" ? localHost.machine : null;
  const canConfigure = Boolean(localHost?.canConfigure);
  const serverWall = resolveDefaultLocalWall(machine, host);

  const serverKey = `${devices.map((d) => d.id).join(",")}|${
    allowedDevices === null ? "*" : [...allowedDevices].sort().join(",")
  }|${serverWall}`;

  const [draft, setDraft] = useState<{ key: string; ids: Set<string>; wall: LocalWallMode }>(
    () => ({
      key: serverKey,
      ids: buildInitialSelection(devices, allowedDevices),
      wall: serverWall,
    }),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [poll, setPoll] = useState<PollState | null>(null);
  const [timedOut, setTimedOut] = useState(false);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const onPendingChangeRef = useRef(onPendingChange);
  onPendingChangeRef.current = onPendingChange;

  const pending = busy || Boolean(poll);
  useEffect(() => {
    onPendingChangeRef.current?.(pending);
  }, [pending]);
  useEffect(() => () => onPendingChangeRef.current?.(false), []);

  useEffect(() => {
    if (!poll) return;
    const ready =
      machine?.status === "online" &&
      machine.wallPassed &&
      (!poll.prevMachineId || machine.machineId !== poll.prevMachineId);
    if (ready) {
      setPoll(null);
      setTimedOut(false);
      return;
    }
    const remaining = poll.deadline - Date.now();
    if (remaining <= 0) {
      setPoll(null);
      setTimedOut(true);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        void Promise.resolve(onRefreshRef.current())
          .catch(() => {
            // Ignore transient refresh failures while polling local runner startup; next tick retries.
          })
          .finally(() => {
            if (!cancelled) setPoll((p) => (p ? { ...p, tick: p.tick + 1 } : null));
          });
      },
      Math.min(POLL_INTERVAL_MS, remaining),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [poll, machine]);

  if (!localHost?.available || !host) return null;

  const serverSelected = buildInitialSelection(devices, allowedDevices);
  const selected = draft.key === serverKey ? draft.ids : serverSelected;
  const selectedWall = draft.key === serverKey ? draft.wall : serverWall;
  const selectedIds = devices.filter((d) => selected.has(d.id)).map((d) => d.id);
  const allSelected = devices.length > 0 && selectedIds.length === devices.length;
  const devicesModified =
    selected.size !== serverSelected.size || [...selected].some((id) => !serverSelected.has(id));
  const wallModified = selectedWall !== serverWall;
  const isModified = devicesModified || wallModified;
  const isAttached = Boolean(machine);
  const showUnisolatedNotice = selectedWall === "host" || host.containerEngine === null;

  const toggleDevice = (deviceId: string, nextChecked: boolean) => {
    setErr("");
    setDraft((prev) => {
      const base = prev.key === serverKey ? prev.ids : serverSelected;
      const wall = prev.key === serverKey ? prev.wall : serverWall;
      const next = new Set(base);
      if (nextChecked) {
        next.add(deviceId);
      } else {
        if (next.size <= 1) return prev;
        next.delete(deviceId);
      }
      return { key: serverKey, ids: next, wall };
    });
  };

  const selectWall = (nextWall: LocalWallMode) => {
    if (!canConfigure || pending) return;
    setErr("");
    setDraft((prev) => {
      const ids = prev.key === serverKey ? prev.ids : serverSelected;
      return { key: serverKey, ids, wall: nextWall };
    });
  };

  const onConfigure = () => {
    if (pending || selectedIds.length === 0) return;
    setBusy(true);
    setErr("");
    setTimedOut(false);
    const prevMachineId = machine?.machineId ?? null;
    const requestedWall = selectedWall;
    void Api.configureLocalHost({
      devices: allSelected ? null : selectedIds,
      wall: requestedWall,
    })
      .then(
        () => {
          setPoll({
            prevMachineId,
            requestedWall,
            deadline: Date.now() + POLL_TIMEOUT_MS,
            tick: 0,
          });
          void Promise.resolve(onRefreshRef.current()).catch(() => {
            // Polling timer handles subsequent refreshes if the immediate reload fails.
          });
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(false));
  };

  const statusIndicator = machine ? (
    machine.status === "online" ? (
      machine.wallPassed ? (
        <M.Status tone="good">Online · Wall verified</M.Status>
      ) : (
        <M.Status tone="working">Verifying wall…</M.Status>
      )
    ) : (
      <M.Status tone={Api.machineTone(machine.status)}>{machine.status}</M.Status>
    )
  ) : poll ? (
    <M.Status tone="working">{poll.prevMachineId ? "Re-attaching…" : "Attaching…"}</M.Status>
  ) : (
    <M.Status tone="needs">Not attached</M.Status>
  );

  const canAttach = !isAttached && canConfigure;
  const canApply = isAttached && isModified && canConfigure;
  const showAction = canAttach || canApply || (Boolean(poll) && canConfigure);
  const actionLabel = busy
    ? isAttached
      ? "Applying…"
      : "Attaching…"
    : poll
      ? poll.prevMachineId
        ? "Applying…"
        : "Attaching…"
      : !isAttached
        ? "Attach this machine"
        : wallModified && !devicesModified
          ? "Apply wall mode"
          : wallModified
            ? "Apply configuration"
            : allSelected
              ? "Allow all detected devices"
              : "Apply device limits";

  const showTimedOut = timedOut && !(machine?.status === "online" && machine.wallPassed);
  const containerWallLabel = host.containerEngine
    ? `Container (${host.containerEngine})`
    : "Container";

  const body = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">This machine</span>
          <span className="truncate font-mono text-xs text-quiet">{host.hostname}</span>
        </div>
        {statusIndicator}
      </div>

      <p className="text-xs leading-relaxed text-soft">
        By default, all detected devices are available and each run claims the device and resources
        it needs. Uncheck devices only to keep them off-limits.
      </p>

      <div className="flex flex-col gap-1.5" data-testid="local-runner-wall-control">
        <span className="text-xs font-semibold text-foreground">Execution wall</span>
        <div
          aria-disabled={!canConfigure || pending || undefined}
          className={
            !canConfigure || pending
              ? "pointer-events-none opacity-60 [&_button]:px-1.5 sm:[&_button]:px-2"
              : "[&_button]:px-1.5 sm:[&_button]:px-2"
          }
        >
          <M.Segmented
            small
            label="Execution wall"
            options={[
              { value: "container" as const, label: containerWallLabel },
              { value: "host" as const, label: "Host (unisolated)" },
            ]}
            chosen={selectedWall}
            onChoose={selectWall}
          />
        </div>
      </div>

      {showUnisolatedNotice && (
        <M.Callout
          tone="needs"
          eyebrow="UNISOLATED_HOST · boundary: app"
          data-testid="local-host-unisolated-notice"
          className="py-2.5"
        >
          <p className="text-xs leading-relaxed text-soft">
            {host.containerEngine === null && selectedWall === "container"
              ? "No Docker or Podman engine was detected on this host. Container wall requires Docker or Podman; otherwise jobs run with Host wall (boundary: app) directly on the host OS without container filesystem or network isolation."
              : "Runs directly on the host OS (boundary: app) without container filesystem or network isolation."}
          </p>
        </M.Callout>
      )}

      {devices.length > 0 ? (
        <ul className="divide-y border-y">
          {devices.map((d) => {
            const cid = `${idPrefix}-${d.id}`;
            const checked = selected.has(d.id);
            const isLastChecked = checked && selected.size <= 1;
            const disabled = !canConfigure || pending || isLastChecked;
            return (
              <li key={d.id} className="flex items-center gap-2.5 py-2 text-xs">
                <P.Checkbox
                  id={cid}
                  checked={checked}
                  disabled={disabled}
                  title={isLastChecked ? "At least one device must remain selected." : undefined}
                  onCheckedChange={(v) => toggleDevice(d.id, v === true)}
                />
                <label
                  htmlFor={cid}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-soft"
                >
                  <span className="font-mono text-[11px] font-medium text-quiet uppercase">
                    {d.kind}
                  </span>
                  <span className="font-semibold text-foreground">{d.name}</span>
                  {d.memoryBytes ? (
                    <span className="font-mono text-quiet tabular-nums">
                      {Api.formatBytes(d.memoryBytes)}
                    </span>
                  ) : null}
                  {d.capabilities?.length ? (
                    <span className="text-quiet">{d.capabilities.join(" · ")}</span>
                  ) : null}
                </label>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-quiet">No compute devices detected on this host.</p>
      )}

      {err && <M.FormError>{err}</M.FormError>}

      {poll && (
        <p className="text-xs text-quiet">
          {poll.requestedWall === "container"
            ? poll.prevMachineId
              ? "Applying configuration and verifying container wall self-test (first image pull may take up to 45s)…"
              : "Attaching local runner and verifying container wall self-test (first image pull may take up to 45s)…"
            : poll.prevMachineId
              ? "Applying configuration and waiting for local runner…"
              : "Waiting for local runner to come online…"}
        </p>
      )}

      {showTimedOut && (
        <p className="text-xs text-quiet">
          Request queued. Container image pull or runner startup may still be running — refresh
          shortly.
        </p>
      )}

      {(showAction || onClose) && (
        <M.Acts>
          {onClose && (
            <M.Act type="button" onClick={onClose}>
              Close
            </M.Act>
          )}
          {showAction && (
            <M.Act
              look="main"
              type="button"
              disabled={pending || selectedIds.length === 0}
              onClick={onConfigure}
            >
              {actionLabel}
            </M.Act>
          )}
        </M.Acts>
      )}
    </>
  );

  if (bare) {
    return (
      <div data-testid="local-runner-panel" className="flex min-w-0 flex-col gap-3 text-sm">
        {body}
      </div>
    );
  }

  return (
    <section
      aria-label="This machine"
      data-testid="local-runner-panel"
      className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-sidebar/50 p-2.5 text-sm sm:p-4"
    >
      {body}
    </section>
  );
}
