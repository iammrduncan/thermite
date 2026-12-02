import * as M from "@iammrduncan/magnesium/parts";
import type { ThermiteClient } from "@thermite/core/client";
import { type FormEvent, useEffect, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  clampResourceAllocation,
  defaultResourceAllocation,
  ResourceAllocationPicker,
} from "./ResourceAllocationPicker.tsx";
import { FieldInput, RunList, useAsync, useForm } from "./ui.tsx";

export function CampaignsView({
  client,
  onNavigate,
}: {
  client: ThermiteClient;
  onNavigate: (hash: string) => void;
}) {
  const f = useForm({ name: "", repoUrl: "", yaml: "" });
  const [dryRun, setDryRun] = useState<Api.DryRunOut | null>(null);
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState<"sample" | "dry" | "create" | null>(null);
  const [allocation, setAllocation] = useState<Api.ResourceAllocation>({});
  const allocTouched = useRef(false);

  const runs = useAsync(async () => (await client.call("runs.list", {})).runs);
  const compute = useAsync(async () => {
    const [m, localHost] = await Promise.all([
      client.call("machines.list", {}).catch(() => ({ machines: [] })),
      Api.getLocalHost().catch(() => null),
    ]);
    return { machines: m.machines, localHost };
  });

  useEffect(() => {
    if (!compute.data || runs.loading) return;
    const machines = compute.data.machines;
    const fallback = compute.data.localHost?.host?.devices;
    const currentRuns = runs.data ?? [];
    if (!allocTouched.current) {
      setAllocation(defaultResourceAllocation(machines, fallback, { runs: currentRuns }));
    } else {
      setAllocation((prev) => clampResourceAllocation(prev, machines, fallback, currentRuns));
    }
  }, [compute.data, runs.data, runs.loading]);

  const onAllocationChange = (next: Api.ResourceAllocation) => {
    allocTouched.current = true;
    setAllocation(next);
  };

  const act = (mode: "sample" | "dry" | "create", fn: () => Promise<void>) => {
    setBusy(mode);
    setFormErr("");
    void fn()
      .catch((e) => setFormErr(Api.errMsg(e)))
      .finally(() => setBusy(null));
  };

  const onSample = () =>
    act("sample", async () => {
      const s = await Api.getMatmulSample();
      f.set({ name: s.name, yaml: s.yaml });
      setDryRun(null);
    });
  const onDry = () =>
    act("dry", async () =>
      setDryRun(
        await client.call("campaigns.dry_run", {
          yaml: f.values.yaml,
          ...(allocation.machineId ? { machineIds: [allocation.machineId] } : {}),
        }),
      ),
    );
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    act("create", async () => {
      const repo = f.values.repoUrl.trim();
      const cmp = await client.call("campaigns.create", {
        name: f.values.name.trim(),
        yaml: f.values.yaml,
        ...(repo ? { repoUrl: repo } : {}),
      });
      const resources =
        allocation.cpuCores !== undefined || allocation.memoryMb !== undefined
          ? allocation
          : defaultResourceAllocation(
              compute.data?.machines ?? [],
              compute.data?.localHost?.host?.devices,
              { runs: runs.data ?? [] },
            );
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        live: true,
        ...(Object.keys(resources).length > 0 ? { resources } : {}),
      });
      onNavigate(`#/runs/${encodeURIComponent(run.runId)}`);
    });
  };

  const canCreate = busy === null && Boolean(f.values.name.trim() && f.values.yaml.trim());

  return (
    <M.Screen
      kind="list"
      title="Campaigns"
      actions={
        <M.Act disabled={busy !== null} onClick={onSample}>
          {busy === "sample" ? "Loading sample..." : "Load matmul-cpu sample"}
        </M.Act>
      }
      sentence="Validate a campaign manifest, check machine capacity, and launch a run."
    >
      <M.Section title="New campaign">
        <M.Form onSubmit={onSubmit}>
          <FieldInput f={f.bind("name", "Campaign name")} req ph="matmul-cpu" />
          <FieldInput
            f={f.bind("repoUrl", "Repository URL (optional)")}
            ph="https://github.com/org/repo"
          />
          <FieldInput f={f.bind("yaml", "Campaign YAML")} req rows={8} mono ph="name: matmul-cpu" />
          <ResourceAllocationPicker
            machines={compute.data?.machines ?? []}
            fallbackDevices={compute.data?.localHost?.host?.devices}
            runs={runs.data ?? []}
            value={allocation}
            onChange={onAllocationChange}
            disabled={busy !== null}
          />
          {dryRun && (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-sidebar p-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <M.Chip tone={dryRun.valid ? "good" : "wrong"}>
                  {dryRun.valid ? "Manifest valid" : "Manifest invalid"}
                </M.Chip>
                <span className="font-semibold">{dryRun.mode}</span>
                <span className="text-soft">{dryRun.planSummary}</span>
              </div>
              <p className="text-xs text-quiet">
                Matched machines:{" "}
                {dryRun.matchedMachines.length ? dryRun.matchedMachines.join(", ") : "None"}
              </p>
              {dryRun.warnings.length > 0 && (
                <ul className="list-disc pl-5 text-xs text-needs">
                  {dryRun.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {formErr && <M.Wrong said={formErr} />}
          <M.Acts>
            <M.Act type="button" disabled={busy !== null || !f.values.yaml.trim()} onClick={onDry}>
              {busy === "dry" ? "Checking..." : "Dry-run check"}
            </M.Act>
            <M.Act look="main" type="submit" disabled={!canCreate}>
              {busy === "create" ? "Starting run..." : "Create & Start Run"}
            </M.Act>
          </M.Acts>
        </M.Form>
      </M.Section>
      <M.Section title="Runs" count={runs.data?.length ?? 0}>
        {runs.loading && <M.Loading what="Loading runs" />}
        {runs.error && <M.Failure said={runs.error} again={() => void runs.reload()} />}
        {!runs.loading && !runs.error && (
          <RunList
            runs={runs.data ?? []}
            emptyText="No runs yet. Load the matmul-cpu sample above to launch your first run."
          />
        )}
      </M.Section>
    </M.Screen>
  );
}
