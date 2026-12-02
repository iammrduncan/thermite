import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { useState } from "react";
import * as Api from "./api.ts";
import { RunList, useAsync } from "./ui.tsx";

export function HomeView({
  client,
  onNeedsCount,
}: {
  client: ThermiteClient;
  onNeedsCount?: (n: number) => void;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");

  const view = useAsync(async () => {
    const [n, r, m, p] = await Promise.all([
      client.call("needs.list", { status: "open" }),
      client.call("runs.list", {}),
      client.call("machines.list", {}),
      Api.listProviders().catch(() => ({ providers: [] })),
    ]);
    onNeedsCount?.(n.needs.length);
    return { needs: n.needs, runs: r.runs, machines: m.machines, providers: p.providers };
  });

  const resolve = (need: Api.NeedSummary, resolution: "approve" | "decline" | "dismiss") => () => {
    setBusyId(need.needId);
    setActErr("");
    const note = notes[need.needId]?.trim();
    void client
      .call("needs.resolve", {
        needId: need.needId,
        runId: need.runId,
        resolution,
        ...(note ? { note } : {}),
      })
      .then(
        () => view.reload(),
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusyId(""));
  };

  const d = view.data;
  const missing = d
    ? [
        ...(!d.providers.length ? [["Connect a model provider", "#/setup"] as const] : []),
        ...(!d.machines.length ? [["Enroll a compute machine", "#/compute"] as const] : []),
        ...(!d.runs.length ? [["Start your first campaign", "#/campaigns"] as const] : []),
      ]
    : [];
  const blockedRunIds = new Set(
    d?.needs.map((n) => n.runId).filter((id): id is string => Boolean(id)) ?? [],
  );
  const active =
    d?.runs.filter((r) => r.status === "running" && !blockedRunIds.has(r.runId)).length ?? 0;
  const open = d?.needs.length ?? 0;
  const tone = open ? "needs" : active ? "working" : "good";
  const chip = open ? "Needs you" : active ? "At work" : "Ready";
  const sentence = open
    ? `${open} open ${open === 1 ? "decision waits" : "decisions wait"} for your review.`
    : active
      ? `${active} ${active === 1 ? "run is" : "runs are"} active with no pending owner decisions.`
      : "Control is ready for your next campaign.";

  return (
    <M.Screen
      kind="home"
      title="Home"
      state={<M.Chip tone={tone}>{chip}</M.Chip>}
      actions={
        <M.Act look={open ? "plain" : "main"} href="#/campaigns">
          New campaign
        </M.Act>
      }
      sentence={sentence}
    >
      {view.loading && <M.Loading what="Loading workspace overview" />}
      {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
      {actErr && <M.Wrong said={actErr} />}
      {!view.loading && !view.error && d && (
        <>
          {missing.length > 0 && (
            <section
              aria-label="Setup readiness"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-sidebar px-4 py-3 text-sm"
            >
              <span className="font-semibold">Finish setup</span>
              <div className="flex flex-wrap items-center gap-4">
                {missing.map(([label, href]) => (
                  <M.Act key={href} look="text" href={href}>
                    {label}
                  </M.Act>
                ))}
              </div>
            </section>
          )}
          <M.Section title="Needs you" count={d.needs.length}>
            {!d.needs.length ? (
              <M.Nothing>No open decisions right now.</M.Nothing>
            ) : (
              <div className="flex flex-col gap-3">
                {d.needs.map((need) => {
                  const busy = busyId === need.needId;
                  return (
                    <div key={need.needId} className="flex flex-col gap-2">
                      <M.NeedCard who={`${need.kind} · ${need.runId}`} question={need.summary}>
                        <M.Act disabled={busy} onClick={resolve(need, "dismiss")}>
                          Dismiss
                        </M.Act>
                        <M.Act look="red" disabled={busy} onClick={resolve(need, "decline")}>
                          Decline
                        </M.Act>
                        <M.Act look="main" disabled={busy} onClick={resolve(need, "approve")}>
                          Approve
                        </M.Act>
                      </M.NeedCard>
                      <M.TextInput
                        aria-label={`Optional note for ${need.needId}`}
                        placeholder="Optional decision note"
                        value={notes[need.needId] ?? ""}
                        onChange={(e) => setNotes((p) => ({ ...p, [need.needId]: e.target.value }))}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </M.Section>
          <M.Section title="Runs" count={d.runs.length}>
            <RunList
              runs={d.runs}
              blockedRunIds={blockedRunIds}
              emptyText="No runs yet. Create a campaign or launch the matmul-cpu sample."
            />
          </M.Section>
        </>
      )}
    </M.Screen>
  );
}
