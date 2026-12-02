import { randomBytes } from "node:crypto";
import { fromPublic } from "@nats-io/nkeys";
import { type CoreActionHandlers, createDoorExecutor, type DoorExecutor } from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import type { ActorRef, PolicyGrant } from "@thermite/core/policy";
import * as A from "../auth/index.ts";
import type { ControlBus, SyncUsersConfigOptions } from "../bus/index.ts";
import {
  type CampaignManifest,
  computeHostProportionalLimits,
  manifestToRunConfig,
  parseCampaignYaml,
} from "../campaigns/index.ts";
import { createKnowledgeStore, type KbCollection } from "../kb/index.ts";
import type { ControlRecord } from "../record/index.ts";
import {
  computeRemainingResources,
  formatMachineResourcesSummary,
  formatRemainingResourcesSummary,
  formatRequestedResources,
  getMatchingGpuDevices,
  machineHasRemainingHeadroom,
  machineMatchesResources,
} from "../resources.ts";
import { listVisibleDirectives } from "./run-data.ts";

type S = string;
type Row = Record<S, unknown>;
export type PluginInstallHookResult = Readonly<{ name: S; version: S; description: S }>;
export type OnPluginInstall = (input: {
  source: S;
  settings?: Readonly<Record<S, S>>;
}) => Promise<PluginInstallHookResult | null | undefined>;
export type OnPluginUninstall = (pluginName: S) => Promise<void>;
type D1 = { record: ControlRecord; sql: PluginSql; bus?: ControlBus };
type D2 = { pluginHost?: PluginHost; natsUrl: S; installedPluginPrefixes?: readonly S[] };
type NUC = Omit<SyncUsersConfigOptions, "runners">;
type D3 = {
  natsUsersConfig?: NUC;
  machineTransports?: ReadonlyMap<S, S>;
  onPluginInstall?: OnPluginInstall;
  onPluginUninstall?: OnPluginUninstall;
};
export type DoorHandlerDeps = Readonly<D1 & D2 & D3>;
type PR = { name: S; version: S; description: S; enabled: boolean; uiEntry?: S };
const toKbCol = ({ collectionId, name, kind, campaignId, description }: KbCollection) => ({
  collectionId,
  name,
  kind,
  ...(campaignId !== undefined ? { campaignId } : {}),
  ...(description !== undefined ? { description } : {}),
});
const str = String;
const rnd = (p: S) => `${p}_${randomBytes(8).toString("hex")}`;
const iso = (ms: number) => new Date(ms).toISOString();
const cp = <T>(a?: readonly T[]) => (a ? [...a] : undefined);
const filt = <V>(m: Readonly<Record<S, V>>, fn: (v: V) => boolean) => Object.values(m).filter(fn);
const jp = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const toG = (g: PolicyGrant) => {
  const s = g.scope;
  const scope = s ? { campaignIds: cp(s.campaignIds), runIds: cp(s.runIds) } : undefined;
  return { ...g, capabilities: [...g.capabilities], scope };
};
const fail = (c: ThermiteErrorCode, m: S): never => {
  throw new ThermiteError(c, m);
};
const must = <T>(v: T | undefined, m: S): T => v ?? fail("NOT_FOUND", m);
const check = (ok: unknown, c: ThermiteErrorCode, m: S) => {
  if (!ok) fail(c, m);
};
const devMatches = (m: M.MachineState, dev: S) =>
  m.devices.length === 0
    ? dev === "cpu"
    : m.devices.some((d) => d.kind === dev || (d.capabilities?.includes(dev) ?? false));
const finNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

type CampaignMeta = Readonly<{
  campaignId: S;
  name: S;
  mode: S;
  repoUrl: S | null;
  manifest?: CampaignManifest;
}>;

function extractAttemptMetrics(a: M.AttemptState, direction?: "min" | "max", mode?: M.RunMode) {
  const extra = a.verdict?.metrics?.extra;
  const candidatePrimary = finNum(a.verdict?.metrics?.primary) ?? finNum(extra?.candidatePrimary);
  const metricDelta = finNum(a.metricDelta) ?? finNum(a.verdict?.metricDelta);
  let baselinePrimary = finNum(extra?.baselinePrimary) ?? finNum(extra?.baseline);
  if (
    baselinePrimary === undefined &&
    candidatePrimary !== undefined &&
    candidatePrimary > 0 &&
    (mode === "hill_climb" || finNum(extra?.meanLogRatio) !== undefined)
  ) {
    const mlr = finNum(extra?.meanLogRatio);
    const factor =
      mlr !== undefined
        ? Math.exp(mlr)
        : metricDelta !== undefined && 1 + metricDelta / 100 > 0
          ? 1 + metricDelta / 100
          : undefined;
    if (factor !== undefined && Number.isFinite(factor) && factor > 0) {
      const est = direction === "max" ? candidatePrimary / factor : candidatePrimary * factor;
      if (Number.isFinite(est)) baselinePrimary = Number(est.toFixed(6));
    }
  }
  const sparkPoint = candidatePrimary ?? finNum(a.verdict?.score);
  return { candidatePrimary, baselinePrimary, metricDelta, sparkPoint };
}

function formatAssignedDeviceLabel(
  m: M.MachineState,
  targetDevice: S,
  resources?: M.ResourceAllocation,
): S {
  if (resources?.gpuCount && resources.gpuCount > 0) {
    const gpus = getMatchingGpuDevices(m, targetDevice);
    if (gpus.length > 0) {
      const first = gpus[0]?.name ?? targetDevice;
      return resources.gpuCount > 1 ? `${resources.gpuCount}x ${first}` : first;
    }
  }
  const matched = m.devices.filter(
    (d) => d.kind === targetDevice || (d.capabilities?.includes(targetDevice) ?? false),
  );
  if (matched.length > 0) {
    const first = matched[0]?.name ?? targetDevice;
    return matched.length > 1 && targetDevice !== "cpu" ? `${matched.length}x ${first}` : first;
  }
  if (m.devices.length > 0) return m.devices[0]?.name ?? targetDevice;
  return targetDevice.toUpperCase();
}
function assertNKey(pk: S): void {
  check(pk.startsWith("U"), "VALIDATION_ERROR", "Runner NKey must start with 'U'.");
  try {
    fromPublic(pk).getPublicKey();
  } catch {
    fail("VALIDATION_ERROR", "Invalid Ed25519 NKey public key.");
  }
}
function sanitizeResources(raw: unknown): M.ResourceAllocation | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "resources must be an object.");
  }
  const src = raw as Record<S, unknown>;
  const out: {
    cpuCores?: number;
    memoryMb?: number;
    gpuCount?: number;
    gpuMemoryMb?: number;
    machineId?: S;
  } = {};
  if (src.cpuCores !== undefined) {
    if (
      typeof src.cpuCores !== "number" ||
      !Number.isFinite(src.cpuCores) ||
      src.cpuCores <= 0 ||
      src.cpuCores > 1024
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "resources.cpuCores must be a positive number (<= 1024).",
      );
    }
    out.cpuCores = src.cpuCores;
  }
  if (src.memoryMb !== undefined) {
    if (typeof src.memoryMb !== "number" || !Number.isInteger(src.memoryMb) || src.memoryMb <= 0) {
      throw new ThermiteError("VALIDATION_ERROR", "resources.memoryMb must be a positive integer.");
    }
    out.memoryMb = src.memoryMb;
  }
  if (src.gpuCount !== undefined) {
    if (
      typeof src.gpuCount !== "number" ||
      !Number.isInteger(src.gpuCount) ||
      src.gpuCount < 0 ||
      src.gpuCount > 64
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "resources.gpuCount must be a non-negative integer (<= 64).",
      );
    }
    out.gpuCount = src.gpuCount;
  }
  if (src.gpuMemoryMb !== undefined) {
    if (
      typeof src.gpuMemoryMb !== "number" ||
      !Number.isInteger(src.gpuMemoryMb) ||
      src.gpuMemoryMb <= 0
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "resources.gpuMemoryMb must be a positive integer.",
      );
    }
    out.gpuMemoryMb = src.gpuMemoryMb;
  }
  if (src.machineId !== undefined) {
    if (typeof src.machineId !== "string") {
      throw new ThermiteError("VALIDATION_ERROR", "resources.machineId must be a string.");
    }
    const trimmed = src.machineId.trim();
    if (trimmed) out.machineId = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
export function createControlDoor(deps: DoorHandlerDeps): DoorExecutor {
  const { record, sql: q, bus, pluginHost, natsUrl } = deps;
  const st = () => record.getState();
  const disp = (ev: M.DomainEvent) => record.dispatch(ev);
  const runAt = new Map<S, S>();
  const kb = createKnowledgeStore({ sql: q, pluginHost, bus });
  const syncRunners = async () => {
    if (!bus) return;
    if (!deps.natsUsersConfig) return bus.reloadServer();
    const r = await q`SELECT machine_id,public_key FROM thermite_machines WHERE status<>'retired'`;
    const runners = r.map((x) => ({ machineId: str(x.machine_id), publicKey: str(x.public_key) }));
    await bus.syncUsersConfig({ ...deps.natsUsersConfig, runners });
  };
  const mapM = (r: Row) => {
    const [machineId, name] = [str(r.machine_id), str(r.name)];
    const l = st().machines[machineId];
    const rawDevs = l?.devices ?? jp<M.DeviceInfo[]>(r.devices);
    const devices = rawDevs.map((d) => ({ ...d, capabilities: cp(d.capabilities) }));
    const wallPlugin = l?.wallPlugin ?? str(r.wall_plugin);
    const wallVersion = l?.wallVersion ?? str(r.wall_version);
    const status = l?.status ?? (r.status as M.MachineStatus);
    const wallPassed = l?.wallPassed ?? Boolean(r.wall_passed);
    const transport = deps.machineTransports?.get(machineId);
    const base = { machineId, name, status, wallPlugin, wallVersion, wallPassed, devices };
    return {
      ...base,
      ...(transport ? { transport } : {}),
      ...(l?.wallDetail ? { wallDetail: l.wallDetail } : {}),
      ...(l?.wallProofDigest ? { wallProofDigest: l.wallProofDigest } : {}),
      ...(l?.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: iso(l.lastHeartbeatAt) } : {}),
      ...(l ? { activeJobs: [...l.activeJobs] } : {}),
      ...(l
        ? {
            telemetry: l.telemetry.map((t) => ({
              id: t.id,
              ...(t.utilizationPct !== undefined ? { utilizationPct: t.utilizationPct } : {}),
              ...(t.memoryUsedBytes !== undefined
                ? { memoryUsedBytes: Math.max(0, Math.trunc(t.memoryUsedBytes)) }
                : {}),
              ...(t.temperatureC !== undefined ? { temperatureC: t.temperatureC } : {}),
              drained: t.drained,
            })),
          }
        : {}),
    };
  };
  const loadCampaignMeta = async (campaignId?: S): Promise<Map<S, CampaignMeta>> => {
    const rows = campaignId
      ? await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns WHERE campaign_id=${campaignId}`
      : await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns`;
    const map = new Map<S, CampaignMeta>();
    for (const row of rows) {
      const cid = str(row.campaign_id);
      let manifest: CampaignManifest | undefined;
      try {
        manifest = parseCampaignYaml(str(row.yaml ?? "")).manifest;
      } catch {
        manifest = undefined;
      }
      map.set(cid, {
        campaignId: cid,
        name: str(row.name ?? ""),
        mode: str(row.mode ?? ""),
        repoUrl: row.repo_url == null ? null : str(row.repo_url),
        manifest,
      });
    }
    return map;
  };
  const loadMachineNames = async (): Promise<Map<S, S>> => {
    const rows = await q`SELECT machine_id,name FROM thermite_machines`;
    return new Map(rows.map((r) => [str(r.machine_id), str(r.name)]));
  };
  const hydrateRunCreatedAt = async (runIds: readonly S[]) => {
    const missing = runIds.filter((id) => !runAt.has(id));
    if (!missing.length) return;
    const rows =
      missing.length === 1
        ? await q`SELECT run_id,at FROM thermite_events WHERE type='run.created' AND run_id=${missing[0] ?? ""}`
        : await q`SELECT run_id,at FROM thermite_events WHERE type='run.created'`;
    for (const row of rows) {
      const rid = row.run_id == null ? "" : str(row.run_id);
      const at = Number(row.at);
      if (rid && Number.isFinite(at) && !runAt.has(rid)) runAt.set(rid, iso(at));
    }
  };
  const toRun = (
    r: M.RunState,
    ctx: {
      curState: M.ControlState;
      campaigns: ReadonlyMap<S, CampaignMeta>;
      machineNames: ReadonlyMap<S, S>;
    },
  ) => {
    const { runId, campaignId, mode, status } = r;
    const { curState, campaigns, machineNames } = ctx;
    const cmp = campaigns.get(campaignId);
    const manifest = cmp?.manifest;
    const campaignName = cmp?.name || manifest?.name || undefined;
    const metricName = manifest?.score?.metric;
    const metricDirection = manifest?.score?.direction;
    const gitOnChampion = r.config.gitPolicy?.onChampion ?? manifest?.git?.onChampion;
    const gitBranch = r.config.gitPolicy?.branch ?? manifest?.git?.branch;

    const runAttempts = filt(curState.attempts, (a) => a.runId === runId);
    const attemptsCount = runAttempts.length;
    const promotedCount = runAttempts.filter((a) => a.status === "promoted").length;
    const heldCount = runAttempts.filter((a) => a.status === "held").length;
    const invalidCount = runAttempts.filter(
      (a) => a.status === "invalidated" || a.verdict?.outcome === "invalid",
    ).length;
    const openNeedsCount = filt(
      curState.needs,
      (n) => n.runId === runId && n.status === "open",
    ).length;

    const judged = runAttempts.filter((a) => a.verdict !== undefined);
    const sparkPoints: number[] = [];
    let baselineMetric: number | undefined;
    for (const a of judged) {
      const m = extractAttemptMetrics(a, metricDirection, mode);
      if (baselineMetric === undefined && m.baselinePrimary !== undefined) {
        baselineMetric = m.baselinePrimary;
      }
      if (m.sparkPoint !== undefined) sparkPoints.push(m.sparkPoint);
    }
    if (baselineMetric === undefined && sparkPoints.length > 0) {
      baselineMetric = sparkPoints[0];
    }
    const sparkline = sparkPoints.length > 0 ? sparkPoints.slice(-40) : undefined;
    const champAttempt =
      (r.championAttemptId ? curState.attempts[r.championAttemptId] : undefined) ??
      [...runAttempts].reverse().find((a) => a.status === "promoted");
    const championMetric = champAttempt
      ? extractAttemptMetrics(champAttempt, metricDirection, mode).sparkPoint
      : undefined;
    const rawDelta =
      baselineMetric !== undefined && championMetric !== undefined && baselineMetric !== 0
        ? metricDirection === "min"
          ? ((baselineMetric - championMetric) / Math.abs(baselineMetric)) * 100
          : ((championMetric - baselineMetric) / Math.abs(baselineMetric)) * 100
        : champAttempt
          ? (finNum(champAttempt.metricDelta) ?? finNum(champAttempt.verdict?.metricDelta))
          : undefined;
    const championDeltaPct =
      rawDelta !== undefined && Number.isFinite(rawDelta) ? Number(rawDelta.toFixed(2)) : undefined;

    const targetDevice = manifest?.device ?? "cpu";
    let assignedId = r.config.resources?.machineId;
    if (!assignedId) {
      const runJobs = Object.values(curState.jobs).filter((j) => j.runId === runId);
      const activeJob =
        runJobs.find((j) => j.status === "running" || j.status === "cancelling") ??
        runJobs[runJobs.length - 1];
      assignedId = activeJob?.machineId;
    }
    if (!assignedId) {
      const onlineMatching = Object.values(curState.machines).filter(
        (m) => m.status === "online" && devMatches(m, targetDevice),
      );
      if (onlineMatching.length === 1) assignedId = onlineMatching[0]?.machineId;
    }
    const assignedMachine = assignedId ? curState.machines[assignedId] : undefined;
    const assignedMachineName = assignedId
      ? (machineNames.get(assignedId) ?? assignedId)
      : undefined;
    const assignedDeviceLabel = assignedMachine
      ? formatAssignedDeviceLabel(assignedMachine, targetDevice, r.config.resources)
      : undefined;

    return {
      runId,
      campaignId,
      ...(campaignName ? { campaignName } : {}),
      mode,
      status,
      live: r.config.live,
      createdAt: runAt.get(runId) ?? iso(0),
      ...(r.config.resources ? { resources: { ...r.config.resources } } : {}),
      ...(metricName ? { metricName } : {}),
      ...(metricDirection ? { metricDirection } : {}),
      ...(gitOnChampion ? { gitOnChampion } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      attemptsCount,
      promotedCount,
      heldCount,
      invalidCount,
      openNeedsCount,
      ...(championMetric !== undefined ? { championMetric } : {}),
      ...(baselineMetric !== undefined ? { baselineMetric } : {}),
      ...(championDeltaPct !== undefined ? { championDeltaPct } : {}),
      ...(sparkline ? { sparkline } : {}),
      ...(assignedMachineName ? { assignedMachineName } : {}),
      ...(assignedDeviceLabel ? { assignedDeviceLabel } : {}),
    };
  };
  const reqRun = (id: S) => must(st().runs[id], `Run "${id}" not found.`);
  const reqAtt = (rid: S, aid: S) => {
    const a = must(st().attempts[aid], `Attempt "${aid}" not found.`);
    return a.runId === rid ? a : fail("NOT_FOUND", `Attempt "${aid}" not found.`);
  };
  const setRun = async <K extends M.RunStatus>(id: S, s: K, actor: ActorRef, why?: S) => {
    reqRun(id);
    await disp({ type: "run.status_changed", runId: id, status: s, reason: why ?? s, actor });
    return { runId: id, status: s };
  };
  const setMach = async <K extends "draining" | "retired">(machineId: S, status: K) => {
    const r =
      await q`UPDATE thermite_machines SET status=${status},updated_at=NOW() WHERE machine_id=${machineId} RETURNING machine_id`;
    check(r.length, "NOT_FOUND", `Machine "${machineId}" not found.`);
    await disp({ type: "machine.status_changed", machineId, status });
    if (status === "retired") await syncRunners();
    return { machineId, status };
  };
  const getSet = async (sec?: S) => {
    const rows = await q`SELECT section,value FROM thermite_settings ORDER BY section`;
    const f = sec ? rows.filter((x) => x.section === sec) : rows;
    return { settings: Object.fromEntries(f.map((r) => [str(r.section), jp(r.value)])) };
  };
  const handlers: CoreActionHandlers = {
    "campaigns.validate": ({ yaml }) => {
      const { valid, errors, warnings } = parseCampaignYaml(yaml);
      return { valid, errors, warnings };
    },
    "campaigns.dry_run": ({ yaml, machineIds: ids }) => {
      const p = parseCampaignYaml(yaml);
      const dev = p.manifest?.device ?? "cpu";
      const curState = st();
      const on = filt(curState.machines, (m) => m.status === "online");
      const scoped = ids ? on.filter((m) => ids.includes(m.machineId)) : on;
      const matched = scoped.filter((m) => devMatches(m, dev));
      const matchedMachines = matched.map((m) => m.machineId);
      const ram = matched
        .flatMap((m) => m.devices)
        .find(
          (d) => (d.kind === dev || d.capabilities?.includes(dev)) && d.memoryBytes,
        )?.memoryBytes;
      const lim = computeHostProportionalLimits({
        runnerRamBytes: ram,
        overrides: p.manifest?.limits,
      });
      const warnings = [
        ...p.warnings,
        ...p.errors,
        ...(p.valid && !matched.length ? [`No online machines match device "${dev}".`] : []),
      ];
      const hwSummary = formatMachineResourcesSummary(matched);
      const reqRes = p.manifest?.resources;
      const effectiveMemMb = reqRes?.memoryMb ?? lim.memoryMb;
      if (p.valid && matched.length > 0) {
        if (reqRes) {
          const reqDesc = formatRequestedResources(reqRes);
          if (reqRes.machineId) {
            const pinned = matched.find((m) => m.machineId === reqRes.machineId);
            if (!pinned) {
              warnings.push(
                `Pinned runner "${reqRes.machineId}" is not among matched online "${dev}" machines.`,
              );
            } else if (!machineMatchesResources(pinned, dev, reqRes)) {
              const avail = formatMachineResourcesSummary([pinned]) || "no capacity reported";
              warnings.push(
                `Pinned runner "${reqRes.machineId}" does not satisfy requested resources (${reqDesc}); available: ${avail}.`,
              );
            } else {
              const headroom = machineHasRemainingHeadroom(pinned, curState, reqRes);
              if (!headroom.ok) {
                const remText = formatRemainingResourcesSummary(headroom.remaining) || "none";
                warnings.push(
                  `Not enough free compute on pinned runner "${reqRes.machineId}" for requested resources (${reqDesc}) (remaining: ${remText}). Close another run, reduce requested resources, or add another machine.`,
                );
              }
            }
          } else {
            const physicallyMatching = matched.filter((m) =>
              machineMatchesResources(m, dev, reqRes),
            );
            if (physicallyMatching.length === 0) {
              const availList = matched
                .slice(0, 4)
                .map(
                  (m) =>
                    `${m.machineId} (${formatMachineResourcesSummary([m]) || "no capacity reported"})`,
                )
                .join("; ");
              warnings.push(
                `No matched online "${dev}" runner satisfies requested resources (${reqDesc}). Available runners: ${availList}.`,
              );
            } else {
              const withHeadroom = physicallyMatching.filter(
                (m) => machineHasRemainingHeadroom(m, curState, reqRes).ok,
              );
              if (withHeadroom.length === 0) {
                const remList = physicallyMatching
                  .slice(0, 4)
                  .map((m) => {
                    const rem = computeRemainingResources(m, curState);
                    return `${m.machineId} (${formatRemainingResourcesSummary(rem) || "no capacity reported"})`;
                  })
                  .join("; ");
                warnings.push(
                  `Not enough free compute on matching runners for requested resources (${reqDesc}) (remaining: ${remList}). Close another run, reduce requested resources, or add another machine.`,
                );
              }
            }
          }
        } else {
          const rems = matched.map((m) => ({
            m,
            rem: computeRemainingResources(m, curState),
          }));
          const allBusy = rems.every(({ rem }) => rem.reserved.runCount > 0);
          const anyConstrained =
            allBusy &&
            rems.every(
              ({ rem }) =>
                (rem.total.ramMb > 0 && rem.memoryMb < effectiveMemMb) ||
                (rem.total.cpuCores > 0 && rem.cpuCores <= 0),
            );
          if (anyConstrained) {
            const remList = rems
              .slice(0, 4)
              .map(
                ({ m, rem }) =>
                  `${m.machineId} (${formatRemainingResourcesSummary(rem) || "no capacity reported"})`,
              )
              .join("; ");
            warnings.push(
              `Remaining unallocated compute on matched runners is constrained by open runs (remaining: ${remList}; estimated limit: ${effectiveMemMb} MiB).`,
            );
          }
        }
      }
      const hwPart = hwSummary ? `; ${hwSummary}` : "";
      const planSummary = `${p.mode} on ${dev} (${matchedMachines.length} machines${hwPart}; limits: ${effectiveMemMb} MiB / ${Math.round(lim.timeoutMs / 1000)}s)`;
      return { valid: p.valid, mode: p.mode, matchedMachines, planSummary, warnings };
    },
    "campaigns.create": async ({ name, yaml, repoUrl }, { nowMs }) => {
      const p = parseCampaignYaml(yaml);
      check(p.valid, "VALIDATION_ERROR", p.errors.join(" "));
      const [campaignId, createdAt] = [rnd("cmp"), iso(nowMs)];
      await q`INSERT INTO thermite_campaigns (campaign_id,name,mode,yaml,repo_url,created_at) VALUES (${campaignId},${name},${p.mode},${yaml},${repoUrl ?? null},${createdAt})`;
      return { campaignId, name, mode: p.mode, createdAt };
    },
    "runs.list": async ({ campaignId: c, status: s, limit }) => {
      const curState = st();
      const runs = filt(
        curState.runs,
        (r) => (!c || r.campaignId === c) && (!s || r.status === s),
      ).slice(0, limit ?? 1e9);
      const [campaigns, machineNames] = await Promise.all([
        loadCampaignMeta(c),
        loadMachineNames(),
        hydrateRunCreatedAt(runs.map((r) => r.runId)),
      ]);
      return { runs: runs.map((r) => toRun(r, { curState, campaigns, machineNames })) };
    },
    "runs.get": async ({ runId }, { nowMs }) => {
      const curState = st();
      const r = must(curState.runs[runId], `Run "${runId}" not found.`);
      const [campaigns, machineNames] = await Promise.all([
        loadCampaignMeta(r.campaignId),
        loadMachineNames(),
        hydrateRunCreatedAt([runId]),
      ]);
      const activeJobByLane = new Map<S, S>();
      for (const j of Object.values(curState.jobs)) {
        if (
          j.runId === runId &&
          j.laneId &&
          (j.status === "running" || j.status === "cancelling")
        ) {
          activeJobByLane.set(j.laneId, j.jobId);
        }
      }
      const lanes = Object.values(r.lanes).map((l) => {
        const activeJobId = activeJobByLane.get(l.laneId);
        return {
          laneId: l.laneId,
          status: l.status,
          ...(activeJobId ? { activeJobId } : {}),
        };
      });
      const directives = listVisibleDirectives(r, nowMs);
      const gs = r.lastGitSync;
      const gitSync = gs
        ? {
            attemptId: gs.attemptId,
            ok: gs.ok,
            ...(gs.ref !== undefined ? { ref: gs.ref } : {}),
            ...(gs.prUrl !== undefined ? { prUrl: gs.prUrl } : {}),
            ...(gs.error !== undefined ? { error: gs.error } : {}),
            syncedAt: Math.max(0, Math.trunc(gs.syncedAt)),
          }
        : undefined;
      return {
        ...toRun(r, { curState, campaigns, machineNames }),
        config: { ...r.config },
        ...(r.championAttemptId !== undefined ? { championAttemptId: r.championAttemptId } : {}),
        infraCrashStreak: Math.max(0, Math.trunc(r.infraCrashStreak)),
        lanes,
        directives,
        ...(gitSync ? { gitSync } : {}),
      };
    },
    "runs.start": async ({ campaignId, live, resources, configOverrides }, { nowMs }) => {
      const [cmp] =
        await q`SELECT mode,yaml FROM thermite_campaigns WHERE campaign_id=${campaignId}`;
      const row = must(cmp, `Campaign "${campaignId}" not found.`);
      const mode = row.mode as M.RunMode;
      const parsed = parseCampaignYaml(str(row.yaml ?? ""));
      const ov = configOverrides as Partial<M.RunConfig> | undefined;
      const ovRes = sanitizeResources(ov?.resources);
      const topRes = sanitizeResources(resources);
      const mergedRes =
        ovRes || topRes ? ({ ...ovRes, ...topRes } as M.ResourceAllocation) : undefined;
      const { resources: _dropRes, ...ovRest } = ov ?? {};
      const hasPatch =
        live !== undefined || Object.keys(ovRest).length > 0 || mergedRes !== undefined;
      const patch: Partial<M.RunConfig> | undefined = hasPatch
        ? {
            ...(live !== undefined ? { live } : {}),
            ...ovRest,
            ...(mergedRes ? { resources: mergedRes } : {}),
          }
        : undefined;
      const cfg = parsed.manifest
        ? manifestToRunConfig(parsed.manifest, patch)
        : {
            mode,
            live: live ?? false,
            gitPolicy: { onChampion: "none" as const },
            ...ovRest,
            ...(mergedRes ? { resources: mergedRes } : {}),
          };
      const runId = rnd("run");
      runAt.set(runId, iso(nowMs));
      await disp({ type: "run.created", runId, campaignId, mode: cfg.mode, config: cfg });
      return { runId, campaignId, status: "running" };
    },
    "runs.pause": (i, c) => setRun(i.runId, "paused", c.actor, i.reason),
    "runs.resume": (i, c) => setRun(i.runId, "running", c.actor, i.reason),
    "runs.close": (i, c) => setRun(i.runId, "closed", c.actor, i.reason),
    "runs.update_config": async ({ runId, patch }, { actor }) => {
      reqRun(runId);
      const p = patch as Partial<M.RunConfig>;
      const res = await disp({ type: "run.config_updated", runId, patch: p, actor });
      return { runId, config: { ...(res.state.runs[runId]?.config ?? {}) } };
    },
    "attempts.list": async ({ runId, limit }) => {
      const curState = st();
      const run = must(curState.runs[runId], `Run "${runId}" not found.`);
      const arr = filt(curState.attempts, (a) => a.runId === runId).slice(0, limit ?? 1e9);
      const [campaigns, evRows] = await Promise.all([
        loadCampaignMeta(run.campaignId),
        q`SELECT payload->>'attemptId' AS attempt_id, at FROM thermite_events WHERE run_id=${runId} AND type='attempt.submitted'`,
      ]);
      const createdByAtt = new Map<S, S>();
      for (const row of evRows) {
        const aid = row.attempt_id == null ? "" : str(row.attempt_id);
        const at = Number(row.at);
        if (aid && Number.isFinite(at) && !createdByAtt.has(aid)) createdByAtt.set(aid, iso(at));
      }
      const direction = campaigns.get(run.campaignId)?.manifest?.score?.direction;
      return {
        attempts: arr.map((a) => {
          const m = extractAttemptMetrics(a, direction, run.mode);
          const createdAt =
            createdByAtt.get(a.attemptId) ??
            (a.verdicts[0]?.judgedAt !== undefined ? iso(a.verdicts[0].judgedAt) : undefined);
          return {
            attemptId: a.attemptId,
            runId: a.runId,
            laneId: a.laneId,
            commitRef: a.commitRef,
            summary: a.summary,
            status: a.status,
            promoted: a.status === "promoted",
            ...(a.parentId !== undefined ? { parentId: a.parentId } : {}),
            ...(a.judgePlugin !== undefined ? { judgePlugin: a.judgePlugin } : {}),
            ...(a.verdict?.outcome !== undefined ? { verdictOutcome: a.verdict.outcome } : {}),
            ...(m.metricDelta !== undefined ? { metricDelta: m.metricDelta } : {}),
            ...(m.baselinePrimary !== undefined ? { baselinePrimary: m.baselinePrimary } : {}),
            ...(m.candidatePrimary !== undefined ? { candidatePrimary: m.candidatePrimary } : {}),
            ...(a.verdict?.summary !== undefined ? { verdictSummary: a.verdict.summary } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
          };
        }),
      };
    },
    "attempts.rejudge": async ({ runId, attemptId, reason }, { actor }) => {
      reqAtt(runId, attemptId);
      const ev = { type: "attempt.rejudge_requested" as const, runId, attemptId, reason, actor };
      const ef = (await disp(ev)).effects.find((e) => e.kind === "dispatch_job");
      return { attemptId, runId, jobId: ef ? ef.job.jobId : `queued:${attemptId}` };
    },
    "attempts.invalidate": async ({ runId, attemptId, reason }, { actor }) => {
      reqAtt(runId, attemptId);
      await disp({ type: "attempt.invalidated", runId, attemptId, reason, actor });
      return { attemptId, runId, invalidated: true };
    },
    "promotions.approve": async ({ runId, attemptId }, { actor }) => {
      const a = reqAtt(runId, attemptId);
      const ok = !["held", "invalidated", "declined"].includes(a.status) && !a.pendingNeedId;
      check(ok, "CONFLICT", `Attempt "${attemptId}" cannot be promoted.`);
      const ev1 = { type: "attempt.promoted" as const, runId, attemptId, commitRef: a.commitRef };
      await disp({ ...ev1, metricDelta: a.metricDelta ?? a.verdict?.metricDelta ?? 0, actor });
      return { attemptId, runId, promoted: true };
    },
    "needs.list": ({ runId: r, status: s }) => ({
      needs: filt(st().needs, (n) => (!r || n.runId === r) && (!s || n.status === s)),
    }),
    "needs.resolve": async ({ needId, runId, resolution, note }, { actor, nowMs }) => {
      const prev = must(st().needs[needId], `Need "${needId}" not found.`);
      check(prev.status !== "resolved", "CONFLICT", `Need "${needId}" already resolved.`);
      const rid = runId ?? prev.runId;
      await disp({ type: "need.resolved", needId, runId: rid, resolution, note, actor });
      return { needId, resolution, resolvedAt: iso(nowMs) };
    },
    "machines.list": async ({ status }) => {
      const rows = await q`SELECT * FROM thermite_machines ORDER BY enrolled_at ASC`;
      return { machines: rows.map(mapM).filter((m) => !status || m.status === status) };
    },
    "machines.get": async ({ machineId }) => {
      const [r] = await q`SELECT * FROM thermite_machines WHERE machine_id=${machineId}`;
      return mapM(must(r, `Machine "${machineId}" not found.`));
    },
    "machines.token_create": ({ label, ttlSeconds }, { nowMs, actor }) =>
      A.createJoinToken(q, label, ttlSeconds ?? 900, nowMs, actor.principalId),
    "machines.enroll": async (i, { nowMs }) => {
      assertNKey(i.publicKey);
      const dup = await q`SELECT machine_id FROM thermite_machines WHERE public_key=${i.publicKey}`;
      check(!dup.length, "CONFLICT", "Runner NKey already enrolled.");
      const machineId = rnd("m");
      await A.consumeJoinToken(q, i.token, machineId, nowMs);
      await q`INSERT INTO thermite_machines (machine_id,name,public_key,status,wall_plugin,wall_version,wall_passed,devices) VALUES (${machineId},${i.name},${i.publicKey},'online',${i.wallPlugin},${i.wallVersion},FALSE,${JSON.stringify(i.devices)}::jsonb)`;
      try {
        await bus?.ensureRunnerConsumer(machineId);
        await syncRunners();
      } catch (err) {
        await q`DELETE FROM thermite_machines WHERE machine_id=${machineId}`.catch(() => {});
        throw err;
      }
      const { devices, wallPlugin, wallVersion } = i;
      await disp({ type: "machine.enrolled", machineId, devices, wallPlugin, wallVersion });
      return { machineId, natsUrl, status: "online" };
    },
    "machines.drain": (i) => setMach(i.machineId, "draining"),
    "machines.retire": (i) => setMach(i.machineId, "retired"),
    "kb.collections_list": async ({ kind, campaignId }, { grant }) => {
      const cols = await kb.listCollections({ kind, campaignId });
      const gCamps = grant.scope?.campaignIds;
      if (!gCamps) return { collections: cols.map(toKbCol) };
      const allowed = new Set(
        (await kb.resolveReadableCollections({ campaignIds: gCamps })).collectionIds,
      );
      return { collections: cols.filter((c) => allowed.has(c.collectionId)).map(toKbCol) };
    },
    "kb.collection_create": async (i, { grant }) => {
      const gCamps = grant.scope?.campaignIds;
      if (gCamps)
        check(
          i.campaignId !== undefined && gCamps.includes(i.campaignId),
          "FORBIDDEN",
          "Collection campaign outside grant scope.",
        );
      return toKbCol(await kb.createCollection(i));
    },
    "kb.search": async (
      { query, collectionIds, campaignId, runId, include_transcripts, limit },
      { grant },
    ) => {
      const resolved = await kb.resolveReadableCollections({
        collectionIds,
        campaignId,
        campaignIds: grant.scope?.campaignIds,
        runId,
      });
      const res = await kb.search({
        query,
        scope: {
          collectionIds: resolved.collectionIds,
          ...(resolved.runId ? { runId: resolved.runId } : {}),
          ownRunOnly: resolved.ownRunOnly,
          includeTranscripts: include_transcripts,
        },
        limit,
      });
      return {
        hits: res.hits.map((h) => ({
          itemId: str(h.itemId),
          collectionId: h.collectionId,
          title: h.title,
          snippet: h.snippet,
          score: h.score,
          kind: h.kind,
        })),
      };
    },
    "kb.item_write": async (
      { collectionId, title, content, kind, campaignId, tags },
      { actor, grant },
    ) => {
      const col = must(
        (await kb.getCollection(collectionId)) ?? undefined,
        `Collection "${collectionId}" not found.`,
      );
      if (campaignId !== undefined)
        check(
          col.campaignId === campaignId,
          "FORBIDDEN",
          `Collection "${collectionId}" does not belong to campaign "${campaignId}".`,
        );
      const gCamps = grant.scope?.campaignIds;
      if (gCamps)
        check(
          col.campaignId !== undefined && gCamps.includes(col.campaignId),
          "FORBIDDEN",
          `Collection "${collectionId}" is outside grant campaign scope.`,
        );
      const res = await kb.writeItem({
        collectionId,
        title,
        content,
        kind,
        meta: tags?.length ? { tags } : undefined,
        by: actor.principalId,
        syncIndex: true,
      });
      return {
        itemId: str(res.itemId),
        versionId: `kbv_${res.itemId}_${res.version}`,
        collectionId: res.collectionId,
      };
    },
    "settings.get": (i) => getSet(i.section),
    "settings.update": async ({ patch }) => {
      for (const [k, v] of Object.entries(patch))
        await q`INSERT INTO thermite_settings (section,value,updated_at) VALUES (${k},${JSON.stringify(v)}::jsonb,NOW()) ON CONFLICT (section) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`;
      return getSet();
    },
    "tokens.list": async (i) => ({ grants: (await A.listGrants(q, i.includeRevoked)).map(toG) }),
    "tokens.create": async (i, { actor }) => {
      const { grant, token } = await A.createGrantToken(q, i, actor.principalId);
      return { grant: toG(grant), token };
    },
    "tokens.revoke": (i) => A.revokeGrant(q, i.grantId),
    "plugins.list": async () => {
      const rows =
        await q<PR>`SELECT name,version,description,enabled FROM thermite_plugins ORDER BY name`;
      const uiOf = (name: S): S | undefined => {
        const u = pluginHost?.getPlugin(name)?.extensions["com.usethermite"].uiEntry;
        return u?.startsWith(`/v1/plugins/${name}/`) ? u : undefined;
      };
      const byName = new Map<S, PR>();
      for (const r of rows) {
        const uiEntry = r.enabled ? uiOf(r.name) : undefined;
        byName.set(r.name, uiEntry ? { ...r, uiEntry } : r);
      }
      if (pluginHost) {
        for (const ep of pluginHost.routes.values()) {
          if (byName.has(ep.pluginName)) continue;
          const m = pluginHost.getPlugin(ep.pluginName);
          const uiEntry = m ? uiOf(m.name) : undefined;
          if (!m || !uiEntry) continue;
          byName.set(m.name, {
            name: m.name,
            version: m.version,
            description: m.description,
            enabled: true,
            uiEntry,
          });
        }
      }
      return { plugins: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
    },
    "plugins.install": async ({ source, settings }) => {
      const loaded = deps.onPluginInstall ? await deps.onPluginInstall({ source, settings }) : null;
      if (loaded) {
        await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${loaded.name},${loaded.version},${loaded.description},${source},${JSON.stringify(settings ?? {})}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
        return { name: loaded.name, version: loaded.version, installed: true };
      }
      const tail = source.split("/").pop() ?? "";
      const name = tail.replace(/[^a-z0-9-]/gi, "-").toLowerCase() || rnd("plg");
      await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${name},'1.0.0','',${source},${JSON.stringify(settings ?? {})}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
      return { name, version: "1.0.0", installed: true };
    },
    "plugins.uninstall": async ({ pluginName }) => {
      const [row] = await q`SELECT name FROM thermite_plugins WHERE name=${pluginName}`;
      check(row, "NOT_FOUND", `Plugin "${pluginName}" not found.`);
      if (deps.onPluginUninstall) {
        await deps.onPluginUninstall(pluginName);
      } else if (pluginHost?.getPlugin(pluginName)) {
        await pluginHost.unload(pluginName);
      }
      await q`DELETE FROM thermite_plugins WHERE name=${pluginName}`;
      return { name: pluginName, uninstalled: true };
    },
    "terminal.input": async ({ runId, laneId, data }, { actor }) => {
      reqRun(runId);
      const m = { laneId, data, actor: actor.principalId };
      await bus?.publishLive(runLiveSubject(runId, "terminal"), m);
      return { runId, accepted: true };
    },
  };
  return createDoorExecutor({
    handlers,
    installedPluginPrefixes: deps.installedPluginPrefixes,
    onAudit: async (e) => {
      await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok) VALUES (${iso(e.at)},${e.action},${e.capability},${e.principalId},${e.principalKind},${e.grantId},TRUE)`;
    },
  });
}
