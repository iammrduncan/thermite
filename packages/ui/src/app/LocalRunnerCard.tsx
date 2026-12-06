import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { useEffect, useId, useRef, useState } from "react";
import * as Api from "./api.ts";

const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 15_000;

type PollState = {
  prevMachineId: string | null;
  deadline: number;
  tick: number;
};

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

  const serverKey = `${devices.map((d) => d.id).join(",")}|${
    allowedDevices === null ? "*" : [...allowedDevices].sort().join(",")
  }`;

  const [draft, setDraft] = useState<{ key: string; ids: Set<string> }>(() => ({
    key: serverKey,
    ids: buildInitialSelection(devices, allowedDevices),
  }));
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
  const selectedIds = devices.filter((d) => selected.has(d.id)).map((d) => d.id);
  const allSelected = devices.length > 0 && selectedIds.length === devices.length;
  const isModified =
    selected.size !== serverSelected.size || [...selected].some((id) => !serverSelected.has(id));
  const isAttached = Boolean(machine);

  const toggleDevice = (deviceId: string, nextChecked: boolean) => {
    setErr("");
    setDraft((prev) => {
      const base = prev.key === serverKey ? prev.ids : serverSelected;
      const next = new Set(base);
      if (nextChecked) {
        next.add(deviceId);
      } else {
        if (next.size <= 1) return prev;
        next.delete(deviceId);
      }
      return { key: serverKey, ids: next };
    });
  };

  const onConfigure = () => {
    if (pending || selectedIds.length === 0) return;
    setBusy(true);
    setErr("");
    setTimedOut(false);
    const prevMachineId = machine?.machineId ?? null;
    void Api.configureLocalHost({ devices: allSelected ? null : selectedIds })
      .then(
        () => {
          setPoll({ prevMachineId, deadline: Date.now() + POLL_TIMEOUT_MS, tick: 0 });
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
        : allSelected
          ? "Allow all detected devices"
          : "Apply device limits";

  const showTimedOut = timedOut && !(machine?.status === "online" && machine.wallPassed);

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
          {poll.prevMachineId
            ? "Applying device configuration and waiting for local runner…"
            : "Waiting for local runner to come online…"}
        </p>
      )}

      {showTimedOut && (
        <p className="text-xs text-quiet">
          Request queued. Refresh shortly if this machine is still starting up.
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
      className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-sidebar/50 p-4 text-sm"
    >
      {body}
    </section>
  );
}
