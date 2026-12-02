import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { type FormEvent, useEffect, useState } from "react";
import * as Api from "./api.ts";
import { Row, Rows, useAsync } from "./ui.tsx";

const RUN_TABS = [
  { id: "summary", label: "Summary" },
  { id: "live", label: "Live trace" },
  { id: "attempts", label: "Attempts" },
  { id: "results", label: "Results" },
] as const;

type RunTab = (typeof RUN_TABS)[number]["id"];

function readRunResources(run: Api.RunDetail): Api.ResourceAllocation | null {
  const raw =
    run.config &&
    typeof run.config === "object" &&
    "resources" in run.config &&
    run.config.resources &&
    typeof run.config.resources === "object"
      ? (run.config.resources as Record<string, unknown>)
      : run.resources && typeof run.resources === "object"
        ? (run.resources as Record<string, unknown>)
        : null;
  if (!raw) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const cpuCores = num(raw.cpuCores);
  const memoryMb = num(raw.memoryMb);
  const gpuCount = num(raw.gpuCount);
  const gpuMemoryMb = num(raw.gpuMemoryMb);
  const machineId = str(raw.machineId);
  if (
    cpuCores === undefined &&
    memoryMb === undefined &&
    gpuCount === undefined &&
    gpuMemoryMb === undefined &&
    machineId === undefined
  ) {
    return null;
  }
  return {
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
  };
}

function SummaryTab({
  run,
  attempts,
  promoted,
  isBlocked,
}: {
  run: Api.RunDetail;
  attempts: number;
  promoted: number;
  isBlocked: boolean;
}) {
  const champ = run.championAttemptId ? (
    <M.CopyId id={run.championAttemptId} label="champion attempt ID" />
  ) : (
    "None yet"
  );
  const resources = readRunResources(run);
  const allocated = Api.formatResourceAllocation(resources);
  const targetMachineId = resources?.machineId ?? "";
  return (
    <>
      <M.Stats>
        <M.Stat label="Mode" number={run.mode} />
        <M.Stat
          label="Status"
          number={isBlocked ? "blocked" : run.status}
          aside={isBlocked ? <M.Chip tone="needs">Needs you</M.Chip> : undefined}
        />
        <M.Stat label="Attempts" number={String(attempts)} />
        <M.Stat label="Promoted" number={String(promoted)} />
      </M.Stats>
      <M.Section title="Details">
        <M.Facts
          facts={[
            { label: "Run ID", value: <M.CopyId id={run.runId} label="run ID" /> },
            { label: "Campaign ID", value: <M.CopyId id={run.campaignId} label="campaign ID" /> },
            { label: "Live stream", value: run.live ? "Enabled" : "Disabled" },
            { label: "Champion", value: champ },
            {
              label: "Allocated compute",
              value: allocated ? (
                <span className="font-mono text-xs tabular-nums">{allocated}</span>
              ) : (
                "Auto (host proportional)"
              ),
            },
            ...(targetMachineId
              ? [
                  {
                    label: "Target machine",
                    value: <M.CopyId id={targetMachineId} label="target machine ID" />,
                  },
                ]
              : []),
          ]}
        />
        <M.Fold title="Run configuration">
          <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
            {JSON.stringify(run.config, null, 2)}
          </pre>
        </M.Fold>
      </M.Section>
    </>
  );
}

function LiveTab({
  runId,
  status,
  messages,
  client,
  onErr,
}: {
  runId: string;
  status: Api.LiveStatus;
  messages: Api.LiveMessage[];
  client: ThermiteClient;
  onErr: (m: string) => void;
}) {
  const [term, setTerm] = useState({ lane: "", input: "", sending: false });
  const tone = status === "open" ? "good" : status === "error" ? "wrong" : "working";
  const hint = status === "open" ? "connected" : status === "error" ? "reconnecting" : "connecting";

  const onSend = (e: FormEvent) => {
    e.preventDefault();
    if (!term.input.trim()) return;
    setTerm((t) => ({ ...t, sending: true }));
    onErr("");
    const lane = term.lane.trim();
    void client
      .call("terminal.input", { runId, ...(lane ? { laneId: lane } : {}), data: term.input })
      .then(
        () => setTerm((t) => ({ ...t, input: "", sending: false })),
        (er) => {
          onErr(Api.errMsg(er));
          setTerm((t) => ({ ...t, sending: false }));
        },
      );
  };

  return (
    <M.Section title="Live trace" hint={hint}>
      <div className="flex items-center gap-2 text-xs text-soft">
        <M.Dot tone={tone} />
        <span>
          EventSource on <M.Mono>/v1/runs/{runId}/live</M.Mono>
        </span>
      </div>
      <div className="max-h-96 overflow-y-auto rounded-lg border bg-sidebar p-3 font-mono text-xs">
        {!messages.length ? (
          <p className="text-quiet">Waiting for live events from Control...</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {messages.map((m) => (
              <li key={m.id} className="break-all">
                <span className="text-quiet">{m.at}</span>{" "}
                <span className="font-semibold text-brand-accent">{m.subject}</span>{" "}
                <span className="text-foreground">
                  {typeof m.data === "string" ? m.data : JSON.stringify(m.data)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <form onSubmit={onSend} className="flex flex-wrap gap-2">
        <M.TextInput
          aria-label="Lane ID (optional)"
          placeholder="Lane ID (optional)"
          value={term.lane}
          onChange={(e) => setTerm((t) => ({ ...t, lane: e.target.value }))}
          className="w-40"
        />
        <M.TextInput
          aria-label="Terminal input"
          placeholder="Send terminal input to run..."
          value={term.input}
          onChange={(e) => setTerm((t) => ({ ...t, input: e.target.value }))}
          className="min-w-0 flex-1"
        />
        <M.Act look="main" type="submit" disabled={term.sending || !term.input.trim()}>
          {term.sending ? "Sending..." : "Send"}
        </M.Act>
      </form>
    </M.Section>
  );
}

function AttemptsTab({
  runId,
  attempts,
  busy,
  client,
  runAct,
}: {
  runId: string;
  attempts: Api.AttemptSummary[];
  busy: boolean;
  client: ThermiteClient;
  runAct: (k: string, fn: () => Promise<unknown>) => () => void;
}) {
  const [reason, setReason] = useState("");
  const why = (k: string) => reason.trim() || `Owner requested ${k} from UI`;
  return (
    <M.Section title="Attempts" count={attempts.length}>
      <M.TextInput
        aria-label="Action reason or note"
        placeholder="Optional reason or note for rejudge / invalidate / promote"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      {!attempts.length ? (
        <M.Nothing>No attempts recorded for this run yet.</M.Nothing>
      ) : (
        <Rows>
          {attempts.map((a) => {
            const noProm =
              busy || a.promoted || ["held", "invalidated", "declined"].includes(a.status);
            const chip: [M.Tone, string] = [
              a.promoted ? "good" : a.status === "invalidated" ? "wrong" : "none",
              a.promoted ? "Promoted" : a.status,
            ];
            const meta = (
              <>
                <M.Mono>{a.commitRef}</M.Mono>
                <span>lane {a.laneId}</span>
                <M.CopyId id={a.attemptId} label="attempt ID" />
              </>
            );
            const acts = (
              <>
                <M.Act
                  disabled={busy}
                  onClick={runAct(`r:${a.attemptId}`, () =>
                    client.call("attempts.rejudge", {
                      runId,
                      attemptId: a.attemptId,
                      reason: why("rejudge"),
                    }),
                  )}
                >
                  Rejudge
                </M.Act>
                <M.Act
                  look="red"
                  disabled={busy || a.status === "invalidated"}
                  onClick={runAct(`i:${a.attemptId}`, () =>
                    client.call("attempts.invalidate", {
                      runId,
                      attemptId: a.attemptId,
                      reason: why("invalidate"),
                    }),
                  )}
                >
                  Invalidate
                </M.Act>
                <M.Act
                  look="main"
                  disabled={noProm}
                  onClick={runAct(`p:${a.attemptId}`, () =>
                    client.call("promotions.approve", {
                      runId,
                      attemptId: a.attemptId,
                      note: reason.trim() || undefined,
                    }),
                  )}
                >
                  Promote
                </M.Act>
              </>
            );
            return (
              <Row
                key={a.attemptId}
                title={a.summary || a.attemptId}
                chip={chip}
                meta={meta}
                actions={acts}
              />
            );
          })}
        </Rows>
      )}
    </M.Section>
  );
}

export function RunView({ runId, client }: { runId: string; client: ThermiteClient }) {
  const [tab, setTab] = useState<RunTab>("summary");
  const [actErr, setActErr] = useState("");
  const [busy, setBusy] = useState("");
  const [needNotes, setNeedNotes] = useState<Record<string, string>>({});
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("connecting");
  const [messages, setMessages] = useState<Api.LiveMessage[]>([]);

  const view = useAsync(async () => {
    const [run, a, n] = await Promise.all([
      client.call("runs.get", { runId }),
      client.call("attempts.list", { runId }),
      client.call("needs.list", { status: "open" }).catch(() => ({ needs: [] })),
    ]);
    const openNeeds = n.needs.filter((item) => item.runId === runId);
    return { run, attempts: a.attempts, openNeeds };
  }, runId);

  useEffect(() => {
    setMessages([]);
    setNeedNotes({});
    return Api.subscribeRunLive(
      runId,
      (m) => setMessages((p) => [...p.slice(-199), m]),
      setLiveStatus,
    );
  }, [runId]);

  const act = (key: string, fn: () => Promise<unknown>) => () => {
    setBusy(key);
    setActErr("");
    void fn()
      .then(
        () => view.reload(),
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(""));
  };

  const run = view.data?.run ?? null;
  const attempts = view.data?.attempts ?? [];
  const openNeeds = view.data?.openNeeds ?? [];
  const isBlocked = openNeeds.length > 0;
  const promoted = attempts.filter((a) => a.promoted);
  const champion = run?.championAttemptId
    ? attempts.find((a) => a.attemptId === run.championAttemptId)
    : promoted[0];
  const winners = promoted.length ? promoted : champion ? [champion] : [];
  const streamTone = liveStatus === "open" ? "good" : liveStatus === "error" ? "wrong" : "working";
  const life = (k: "runs.pause" | "runs.resume" | "runs.close") =>
    act(k, () => client.call(k, { runId }));
  const resolveNeed = (need: Api.NeedSummary, resolution: "approve" | "decline" | "dismiss") =>
    act(`need:${need.needId}`, () => {
      const note = needNotes[need.needId]?.trim();
      return client.call("needs.resolve", {
        needId: need.needId,
        runId: need.runId,
        resolution,
        ...(note ? { note } : {}),
      });
    });

  const stateEl = run && (
    <span className="inline-flex items-center gap-2">
      <M.Chip tone={isBlocked ? "needs" : Api.runTone(run.status)}>
        {isBlocked ? "blocked" : run.status}
      </M.Chip>
      {!isBlocked && run.status === "running" && (
        <M.Dot tone={streamTone} label={`Live stream ${liveStatus}`} />
      )}
    </span>
  );
  const actions = run && run.status !== "closed" && (
    <>
      {run.status === "running" && (
        <M.Act disabled={Boolean(busy)} onClick={life("runs.pause")}>
          Pause
        </M.Act>
      )}
      {run.status === "paused" && (
        <M.Act look="main" disabled={Boolean(busy)} onClick={life("runs.resume")}>
          Resume
        </M.Act>
      )}
      <M.Act look="red" disabled={Boolean(busy)} onClick={life("runs.close")}>
        Close
      </M.Act>
    </>
  );

  return (
    <M.Screen
      kind="detail"
      crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
      title={runId}
      state={stateEl}
      actions={actions}
      tabs={
        <M.Tabs
          label="Run views"
          tabs={RUN_TABS}
          chosen={tab}
          onChoose={(id) => setTab(id as RunTab)}
        />
      }
    >
      {view.loading && <M.Loading what={`Loading run ${runId}`} />}
      {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
      {actErr && <M.Wrong said={actErr} />}
      {!view.loading && !view.error && run && isBlocked && (
        <M.Section title="Needs you" count={openNeeds.length}>
          <div className="flex flex-col gap-3">
            {openNeeds.map((need) => (
              <div key={need.needId} className="flex flex-col gap-2">
                <M.NeedCard who={`${need.kind} · ${need.runId}`} question={need.summary}>
                  <M.Act disabled={Boolean(busy)} onClick={resolveNeed(need, "dismiss")}>
                    Dismiss
                  </M.Act>
                  <M.Act look="red" disabled={Boolean(busy)} onClick={resolveNeed(need, "decline")}>
                    Decline
                  </M.Act>
                  <M.Act
                    look="main"
                    disabled={Boolean(busy)}
                    onClick={resolveNeed(need, "approve")}
                  >
                    Approve
                  </M.Act>
                </M.NeedCard>
                <M.TextInput
                  aria-label={`Optional note for ${need.needId}`}
                  placeholder="Optional decision note"
                  value={needNotes[need.needId] ?? ""}
                  onChange={(e) => setNeedNotes((p) => ({ ...p, [need.needId]: e.target.value }))}
                />
              </div>
            ))}
          </div>
        </M.Section>
      )}
      {!view.loading && !view.error && run && tab === "summary" && (
        <SummaryTab
          run={run}
          attempts={attempts.length}
          promoted={promoted.length}
          isBlocked={isBlocked}
        />
      )}
      {!view.loading && !view.error && run && tab === "live" && (
        <LiveTab
          runId={runId}
          status={liveStatus}
          messages={messages}
          client={client}
          onErr={setActErr}
        />
      )}
      {!view.loading && !view.error && run && tab === "attempts" && (
        <AttemptsTab
          runId={runId}
          attempts={attempts}
          busy={Boolean(busy)}
          client={client}
          runAct={act}
        />
      )}
      {!view.loading && !view.error && run && tab === "results" && (
        <>
          <M.Section title="Champion & promoted attempts" count={winners.length}>
            {!winners.length ? (
              <M.Empty>
                No promoted attempts yet. Promote a verified attempt from the Attempts tab.
              </M.Empty>
            ) : (
              <Rows>
                {winners.map((a) => (
                  <Row
                    key={a.attemptId}
                    title={a.summary || a.attemptId}
                    chip={["good", a.attemptId === run.championAttemptId ? "Champion" : "Promoted"]}
                    actions={<M.Mono>{a.commitRef}</M.Mono>}
                  />
                ))}
              </Rows>
            )}
          </M.Section>
          <M.Section title="Pull locally">
            <p className="text-sm text-soft">
              Fetch the read-only git bundle for this run with the Thermite CLI:
            </p>
            <div className="rounded-md border bg-sidebar px-3 py-2">
              <M.CopyId id={`thermite pull ${runId}`} label="pull command" />
            </div>
          </M.Section>
        </>
      )}
    </M.Screen>
  );
}
