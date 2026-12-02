import * as P from "@iammrduncan/magnesium/primitives";
import { useId, useState } from "react";
import * as Api from "./api.ts";

const SHARE_PRESETS = [
  { label: "25%", share: 0.25 },
  { label: "50%", share: 0.5 },
  { label: "75%", share: 0.75 },
  { label: "All", share: 1 },
] as const;

type ClaimTotals = Readonly<{
  cores: number;
  ramMb: number;
  gpus: number;
  gpuVramMb: number;
  runCount: number;
}>;

type PhysicalCapacity = Readonly<{
  detected: boolean;
  totalCores: number;
  totalRamMb: number;
  totalGpus: number;
  totalGpuVramMb: number;
  singleGpuVramMb: number;
}>;

type ResolvedCapacity = Readonly<{
  detected: boolean;
  totalCores: number;
  totalRamMb: number;
  totalGpus: number;
  totalGpuVramMb: number;
  claimedCores: number;
  claimedRamMb: number;
  claimedGpus: number;
  claimedGpuVramMb: number;
  claimedRunCount: number;
  availCores: number;
  availRamMb: number;
  availGpus: number;
  availGpuVramMb: number;
  exhausted: boolean;
  sourceLabel: string;
}>;

function maxSingleGpuVramBytes(summary: Api.MachineResourceSummary): number {
  let max = 0;
  for (const g of summary.gpus) {
    if (g.memoryBytes > max) max = g.memoryBytes;
  }
  return max;
}

function resolvePhysical(summary: Api.MachineResourceSummary): PhysicalCapacity {
  const detected = summary.cpuCores > 0 || summary.ramBytes > 0 || summary.gpus.length > 0;
  const totalCores =
    summary.cpuCores > 0 ? Math.min(1024, Math.max(1, Math.round(summary.cpuCores))) : 8;
  const rawRamMb = summary.ramBytes > 0 ? Math.floor(summary.ramBytes / 1024 ** 2) : 16 * 1024;
  const totalRamMb = Math.max(512, rawRamMb);
  const totalGpus = Math.min(64, Math.max(0, summary.gpus.length));
  const totalGpuVramMb =
    summary.totalGpuVramBytes > 0
      ? Math.max(512, Math.floor(summary.totalGpuVramBytes / 1024 ** 2))
      : 0;
  const singleVramBytes = maxSingleGpuVramBytes(summary);
  const singleGpuVramMb =
    singleVramBytes > 0 ? Math.max(512, Math.floor(singleVramBytes / 1024 ** 2)) : 0;
  return { detected, totalCores, totalRamMb, totalGpus, totalGpuVramMb, singleGpuVramMb };
}

function sumClaims(runs: readonly Api.RunSummary[]): ClaimTotals {
  let cores = 0;
  let ramMb = 0;
  let gpus = 0;
  let gpuVramMb = 0;
  let runCount = 0;
  for (const r of runs) {
    const res = r.resources;
    if (!res) continue;
    let claimed = false;
    if (typeof res.cpuCores === "number" && Number.isFinite(res.cpuCores) && res.cpuCores > 0) {
      cores += res.cpuCores;
      claimed = true;
    }
    if (typeof res.memoryMb === "number" && Number.isFinite(res.memoryMb) && res.memoryMb > 0) {
      ramMb += res.memoryMb;
      claimed = true;
    }
    if (typeof res.gpuCount === "number" && Number.isFinite(res.gpuCount) && res.gpuCount > 0) {
      gpus += res.gpuCount;
      claimed = true;
    }
    if (
      typeof res.gpuMemoryMb === "number" &&
      Number.isFinite(res.gpuMemoryMb) &&
      res.gpuMemoryMb > 0
    ) {
      gpuVramMb += res.gpuMemoryMb;
      claimed = true;
    }
    if (claimed) runCount += 1;
  }
  return { cores, ramMb, gpus, gpuVramMb, runCount };
}

const floorClean = (v: number): number => Math.max(0, Math.floor(Math.round(v * 1e6) / 1e6));

function buildResolved(
  phys: PhysicalCapacity,
  claimed: ClaimTotals,
  sourceLabel: string,
): ResolvedCapacity {
  const availCores = floorClean(phys.totalCores - claimed.cores);
  const availRamMb = floorClean(phys.totalRamMb - claimed.ramMb);
  const availGpus = floorClean(phys.totalGpus - claimed.gpus);
  const availGpuVramMb =
    phys.totalGpuVramMb > 0 && availGpus > 0
      ? Math.min(phys.singleGpuVramMb, floorClean(phys.totalGpuVramMb - claimed.gpuVramMb))
      : 0;
  return {
    detected: phys.detected,
    totalCores: phys.totalCores,
    totalRamMb: phys.totalRamMb,
    totalGpus: phys.totalGpus,
    totalGpuVramMb: phys.singleGpuVramMb,
    claimedCores: claimed.cores,
    claimedRamMb: claimed.ramMb,
    claimedGpus: claimed.gpus,
    claimedGpuVramMb: claimed.gpuVramMb,
    claimedRunCount: claimed.runCount,
    availCores,
    availRamMb,
    availGpus,
    availGpuVramMb,
    exhausted: availCores <= 0 || availRamMb < 512,
    sourceLabel,
  };
}

function resolveCapacity(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  machineId?: string,
  runs?: readonly Api.RunSummary[],
): ResolvedCapacity {
  const online = machines.filter((m) => m.status === "online");
  const pinned = machineId ? online.find((m) => m.machineId === machineId) : undefined;
  const openRuns = (runs ?? []).filter(Api.isOpenRun);

  const singleTarget = pinned ?? (online.length === 1 ? online[0] : undefined);
  if (singleTarget) {
    const phys = resolvePhysical(Api.summarizeMachineResources(singleTarget.devices));
    const includeUnpinned = online.length === 1;
    const matchingRuns = openRuns.filter((r) => {
      const rid = r.resources?.machineId;
      return rid === singleTarget.machineId || (includeUnpinned && !rid);
    });
    return buildResolved(phys, sumClaims(matchingRuns), singleTarget.name);
  }

  if (online.length > 1) {
    const onlineIds = new Set(online.map((m) => m.machineId));
    const unpinnedClaims = sumClaims(openRuns.filter((r) => !r.resources?.machineId));
    const poolClaims = sumClaims(
      openRuns.filter((r) => !r.resources?.machineId || onlineIds.has(r.resources.machineId)),
    );

    let detected = false;
    let totalCores = 0;
    let totalRamMb = 0;
    let totalGpus = 0;
    let totalGpuVramMb = 0;
    let bestCores = 0;
    let bestRamMb = 0;
    let bestGpus = 0;
    let bestVramMb = 0;
    let poolCoresAfterPinned = 0;
    let poolRamAfterPinned = 0;
    let poolGpusAfterPinned = 0;
    let poolVramAfterPinned = 0;

    for (const m of online) {
      const phys = resolvePhysical(Api.summarizeMachineResources(m.devices));
      if (phys.detected) detected = true;
      if (phys.totalCores > totalCores) totalCores = phys.totalCores;
      if (phys.totalRamMb > totalRamMb) totalRamMb = phys.totalRamMb;
      if (phys.totalGpus > totalGpus) totalGpus = phys.totalGpus;
      if (phys.singleGpuVramMb > totalGpuVramMb) totalGpuVramMb = phys.singleGpuVramMb;

      const pinnedClaims = sumClaims(
        openRuns.filter((r) => r.resources?.machineId === m.machineId),
      );
      const mCores = floorClean(phys.totalCores - pinnedClaims.cores);
      const mRamMb = floorClean(phys.totalRamMb - pinnedClaims.ramMb);
      const mGpus = floorClean(phys.totalGpus - pinnedClaims.gpus);
      const mPoolVramMb =
        phys.totalGpuVramMb > 0 && mGpus > 0
          ? floorClean(phys.totalGpuVramMb - pinnedClaims.gpuVramMb)
          : 0;
      const mSingleVramMb = Math.min(phys.singleGpuVramMb, mPoolVramMb);

      if (mCores > 0 && mRamMb >= 512) {
        poolCoresAfterPinned += mCores;
        poolRamAfterPinned += mRamMb;
        poolGpusAfterPinned += mGpus;
        poolVramAfterPinned += mPoolVramMb;
        if (mCores > bestCores) bestCores = mCores;
        if (mRamMb > bestRamMb) bestRamMb = mRamMb;
        if (mGpus > bestGpus) bestGpus = mGpus;
        if (mSingleVramMb > bestVramMb) bestVramMb = mSingleVramMb;
      }
    }

    const poolAvailCores = floorClean(poolCoresAfterPinned - unpinnedClaims.cores);
    const poolAvailRamMb = floorClean(poolRamAfterPinned - unpinnedClaims.ramMb);
    const poolAvailGpus = floorClean(poolGpusAfterPinned - unpinnedClaims.gpus);
    const poolAvailVramMb = floorClean(poolVramAfterPinned - unpinnedClaims.gpuVramMb);

    const availCores = Math.min(bestCores, poolAvailCores);
    const availRamMb = Math.min(bestRamMb, poolAvailRamMb);
    const availGpus = Math.min(bestGpus, poolAvailGpus);
    const availGpuVramMb = availGpus > 0 ? Math.min(bestVramMb, poolAvailVramMb) : 0;

    return {
      detected,
      totalCores: totalCores || 8,
      totalRamMb: totalRamMb || 16 * 1024,
      totalGpus,
      totalGpuVramMb,
      claimedCores: poolClaims.cores,
      claimedRamMb: poolClaims.ramMb,
      claimedGpus: poolClaims.gpus,
      claimedGpuVramMb: poolClaims.gpuVramMb,
      claimedRunCount: poolClaims.runCount,
      availCores,
      availRamMb,
      availGpus,
      availGpuVramMb,
      exhausted: availCores <= 0 || availRamMb < 512,
      sourceLabel: `${online.length} online`,
    };
  }

  if (fallbackDevices && fallbackDevices.length > 0) {
    const phys = resolvePhysical(Api.summarizeMachineResources(fallbackDevices));
    return buildResolved(phys, sumClaims(openRuns), "This machine");
  }

  const defaults: PhysicalCapacity = {
    detected: false,
    totalCores: 8,
    totalRamMb: 16 * 1024,
    totalGpus: 0,
    totalGpuVramMb: 0,
    singleGpuVramMb: 0,
  };
  return buildResolved(defaults, sumClaims(openRuns), "Default limits");
}

function snapMemoryMb(rawMb: number, maxMb: number): number {
  const minMb = Math.min(512, maxMb);
  if (rawMb >= maxMb) return maxMb;
  if (maxMb <= 1024) {
    const snapped = Math.round(rawMb / 128) * 128;
    return Math.min(maxMb, Math.max(minMb, snapped));
  }
  const stepGib = maxMb >= 16 * 1024 ? 1 : 0.5;
  const snappedGib = Math.round(rawMb / 1024 / stepGib) * stepGib;
  return Math.min(maxMb, Math.max(minMb, Math.round(snappedGib * 1024)));
}

function mbToFloorGiB(mb: number): number {
  if (mb <= 0) return 0;
  const floored = Math.floor((mb / 1024) * 10) / 10;
  return mb >= 512 ? Math.max(0.5, floored) : floored;
}

function mbToDisplayGiB(mb: number, maxMb: number): number {
  if (mb <= 0 || maxMb <= 0) return 0;
  if (mb >= maxMb) return mbToFloorGiB(maxMb);
  return Math.round((mb / 1024) * 10) / 10;
}

function formatGiB(gib: number): string {
  const rounded = Math.round(gib);
  return Math.abs(gib - rounded) < 0.05 ? String(rounded) : gib.toFixed(1);
}

function buildPresetAllocation(
  cap: ResolvedCapacity,
  share: number,
  machineId: string | undefined,
  includeGpu: boolean,
): Api.ResourceAllocation {
  if (cap.exhausted) {
    return machineId ? { machineId } : {};
  }
  const cpuCores =
    share >= 1
      ? cap.availCores
      : Math.max(1, Math.min(cap.availCores, Math.round(cap.availCores * share)));
  const memoryMb =
    share >= 1 ? cap.availRamMb : snapMemoryMb(cap.availRamMb * share, cap.availRamMb);
  const base: Api.ResourceAllocation = {
    cpuCores,
    memoryMb,
    ...(machineId ? { machineId } : {}),
  };
  if (includeGpu && cap.availGpus > 0) {
    const gpuCount =
      share >= 1
        ? cap.availGpus
        : Math.max(1, Math.min(cap.availGpus, Math.round(cap.availGpus * share)));
    const gpuMemoryMb =
      cap.availGpuVramMb >= 512
        ? share >= 1
          ? cap.availGpuVramMb
          : snapMemoryMb(cap.availGpuVramMb * share, cap.availGpuVramMb)
        : undefined;
    return {
      ...base,
      gpuCount,
      ...(gpuMemoryMb ? { gpuMemoryMb } : {}),
    };
  }
  return base;
}

export function defaultResourceAllocation(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  opts?: { includeGpu?: boolean; runs?: readonly Api.RunSummary[] },
): Api.ResourceAllocation {
  const cap = resolveCapacity(machines, fallbackDevices, undefined, opts?.runs);
  return buildPresetAllocation(cap, 0.5, undefined, opts?.includeGpu ?? false);
}

export function clampResourceAllocation(
  value: Api.ResourceAllocation,
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  runs?: readonly Api.RunSummary[],
): Api.ResourceAllocation {
  const online = machines.filter((m) => m.status === "online");
  const validMachineId =
    value.machineId && online.some((m) => m.machineId === value.machineId)
      ? value.machineId
      : undefined;
  const cap = resolveCapacity(machines, fallbackDevices, validMachineId, runs);
  if (!cap.detected && cap.claimedRunCount === 0) return value;

  if (cap.exhausted) {
    const next: Api.ResourceAllocation = validMachineId ? { machineId: validMachineId } : {};
    const unchanged =
      value.cpuCores === undefined &&
      value.memoryMb === undefined &&
      value.gpuCount === undefined &&
      value.gpuMemoryMb === undefined &&
      value.machineId === validMachineId;
    return unchanged ? value : next;
  }

  let changed = validMachineId !== value.machineId;
  const cpuCores =
    value.cpuCores !== undefined
      ? Math.max(1, Math.min(cap.availCores, Math.round(value.cpuCores)))
      : undefined;
  if (cpuCores !== value.cpuCores) changed = true;

  const minRamMb = Math.min(512, cap.availRamMb);
  const memoryMb =
    value.memoryMb !== undefined
      ? Math.max(minRamMb, Math.min(cap.availRamMb, Math.round(value.memoryMb)))
      : undefined;
  if (memoryMb !== value.memoryMb) changed = true;

  const gpuCount =
    value.gpuCount !== undefined && value.gpuCount > 0 && cap.availGpus > 0
      ? Math.min(cap.availGpus, Math.round(value.gpuCount))
      : undefined;
  if (gpuCount !== value.gpuCount) changed = true;

  const minVramMb = cap.availGpuVramMb >= 512 ? 512 : 0;
  const gpuMemoryMb =
    gpuCount && gpuCount > 0 && cap.availGpuVramMb >= 512 && value.gpuMemoryMb !== undefined
      ? Math.max(minVramMb, Math.min(cap.availGpuVramMb, Math.round(value.gpuMemoryMb)))
      : undefined;
  if (gpuMemoryMb !== value.gpuMemoryMb) changed = true;

  if (!changed) return value;
  return {
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(validMachineId ? { machineId: validMachineId } : {}),
  };
}

function NumericField({
  id,
  ariaLabel,
  value,
  min,
  max,
  step,
  disabled,
  integer = false,
  onCommit,
}: {
  id: string;
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  integer?: boolean;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (integer ? String(Math.round(value)) : formatGiB(value));

  const clampValue = (n: number) => {
    const clamped = Math.min(max, Math.max(min, n));
    return integer ? Math.round(clamped) : Math.round(clamped * 10) / 10;
  };

  return (
    <P.Input
      id={id}
      type="number"
      aria-label={ariaLabel}
      inputMode={integer ? "numeric" : "decimal"}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={shown}
      onFocus={() => setDraft(integer ? String(Math.round(value)) : formatGiB(value))}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (!raw.trim()) return;
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          onCommit(clampValue(parsed));
        }
      }}
      onBlur={() => {
        if (draft !== null) {
          const parsed = Number(draft);
          if (Number.isFinite(parsed)) onCommit(clampValue(parsed));
        }
        setDraft(null);
      }}
      className="h-7 w-20 bg-background px-2 text-right font-mono text-xs tabular-nums"
    />
  );
}

export function ResourceAllocationPicker({
  machines,
  fallbackDevices,
  runs,
  value,
  onChange,
  disabled = false,
  compact = false,
}: {
  machines: readonly Api.MachineSummary[];
  fallbackDevices?: readonly Api.DeviceInfo[];
  runs?: readonly Api.RunSummary[];
  value: Api.ResourceAllocation;
  onChange: (next: Api.ResourceAllocation) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const idPrefix = useId();
  const onlineMachines = machines.filter((m) => m.status === "online");
  const pinnedMachineId =
    value.machineId && onlineMachines.some((m) => m.machineId === value.machineId)
      ? value.machineId
      : undefined;
  const cap = resolveCapacity(machines, fallbackDevices, pinnedMachineId, runs);
  const exhausted = cap.exhausted;
  const controlsDisabled = disabled || exhausted;

  const fallbackDefaults = buildPresetAllocation(cap, 0.5, pinnedMachineId, false);
  const currentCores =
    cap.availCores > 0
      ? Math.max(
          1,
          Math.min(cap.availCores, Math.round(value.cpuCores ?? fallbackDefaults.cpuCores ?? 1)),
        )
      : 0;
  const minRamMb = cap.availRamMb >= 512 ? 512 : 0;
  const currentRamMb =
    cap.availRamMb >= 512
      ? Math.max(
          minRamMb,
          Math.min(
            cap.availRamMb,
            Math.round(value.memoryMb ?? fallbackDefaults.memoryMb ?? minRamMb),
          ),
        )
      : 0;
  const currentGpuCount =
    cap.availGpus > 0 ? Math.max(0, Math.min(cap.availGpus, Math.round(value.gpuCount ?? 0))) : 0;
  const minVramMb = cap.availGpuVramMb >= 512 ? 512 : 0;
  const defaultVramMb =
    cap.availGpuVramMb >= 512 ? snapMemoryMb(cap.availGpuVramMb * 0.5, cap.availGpuVramMb) : 0;
  const currentGpuVramMb =
    currentGpuCount > 0 && cap.availGpuVramMb >= 512
      ? Math.max(
          minVramMb,
          Math.min(cap.availGpuVramMb, Math.round(value.gpuMemoryMb ?? defaultVramMb)),
        )
      : 0;

  const maxRamGiB = mbToFloorGiB(cap.availRamMb);
  const totalRamGiB = mbToFloorGiB(cap.totalRamMb);
  const minRamGiB =
    cap.availRamMb < 512
      ? 0
      : maxRamGiB >= 2 && currentRamMb >= 1024
        ? 1
        : Math.min(0.5, maxRamGiB);
  const ramStep = maxRamGiB >= 64 ? 1 : maxRamGiB > 0 && maxRamGiB < 1 ? 0.1 : 0.5;
  const currentRamGiB = mbToDisplayGiB(currentRamMb, cap.availRamMb);

  const maxVramGiB = cap.availGpuVramMb > 0 ? mbToFloorGiB(cap.availGpuVramMb) : 0;
  const totalVramGiB = cap.totalGpuVramMb > 0 ? mbToFloorGiB(cap.totalGpuVramMb) : 0;
  const minVramGiB =
    cap.availGpuVramMb < 512
      ? 0
      : maxVramGiB >= 2 && currentGpuVramMb >= 1024
        ? 1
        : Math.min(0.5, maxVramGiB);
  const vramStep = maxVramGiB >= 64 ? 1 : maxVramGiB > 0 && maxVramGiB < 1 ? 0.1 : 0.5;
  const currentVramGiB =
    cap.availGpuVramMb > 0 ? mbToDisplayGiB(currentGpuVramMb, cap.availGpuVramMb) : 0;

  const emit = (patch: Partial<Api.ResourceAllocation>, clearKeys?: readonly string[]) => {
    if (exhausted) return;
    const next: Record<string, unknown> = {
      cpuCores: currentCores,
      memoryMb: currentRamMb,
      ...(currentGpuCount > 0 ? { gpuCount: currentGpuCount } : {}),
      ...(currentGpuCount > 0 && currentGpuVramMb > 0 ? { gpuMemoryMb: currentGpuVramMb } : {}),
      ...(pinnedMachineId ? { machineId: pinnedMachineId } : {}),
      ...patch,
    };
    if (clearKeys) {
      for (const k of clearKeys) delete next[k];
    }
    if (!next.gpuCount || Number(next.gpuCount) <= 0) {
      delete next.gpuCount;
      delete next.gpuMemoryMb;
    }
    if (!next.machineId) delete next.machineId;
    onChange(next as Api.ResourceAllocation);
  };

  const setRamFromGiB = (gib: number) => {
    if (cap.availRamMb < 512) return;
    const mb =
      Math.abs(gib - maxRamGiB) < 0.01
        ? cap.availRamMb
        : Math.max(minRamMb, Math.min(cap.availRamMb, Math.round(gib * 1024)));
    emit({ memoryMb: mb });
  };

  const setGpuCount = (count: number) => {
    const clamped = Math.max(0, Math.min(cap.availGpus, Math.round(count)));
    if (clamped <= 0) {
      emit({}, ["gpuCount", "gpuMemoryMb"]);
      return;
    }
    const nextVram =
      cap.availGpuVramMb >= 512
        ? currentGpuVramMb > 0
          ? currentGpuVramMb
          : snapMemoryMb(cap.availGpuVramMb * 0.5, cap.availGpuVramMb)
        : undefined;
    emit({ gpuCount: clamped, ...(nextVram ? { gpuMemoryMb: nextVram } : {}) });
  };

  const setVramFromGiB = (gib: number) => {
    if (cap.availGpuVramMb < 512) return;
    const mb =
      Math.abs(gib - maxVramGiB) < 0.01
        ? cap.availGpuVramMb
        : Math.max(minVramMb, Math.min(cap.availGpuVramMb, Math.round(gib * 1024)));
    emit({ gpuMemoryMb: mb });
  };

  const onMachineChange = (nextId: string) => {
    const nextMachineId = nextId || undefined;
    const nextCap = resolveCapacity(machines, fallbackDevices, nextMachineId, runs);
    if (nextCap.exhausted) {
      onChange(nextMachineId ? { machineId: nextMachineId } : {});
      return;
    }
    if (currentCores <= 0 || currentRamMb < 512) {
      onChange(buildPresetAllocation(nextCap, 0.5, nextMachineId, currentGpuCount > 0));
      return;
    }
    const nextMinRam = Math.min(512, nextCap.availRamMb);
    const nextCores = Math.max(1, Math.min(nextCap.availCores, currentCores));
    const nextRam = Math.max(nextMinRam, Math.min(nextCap.availRamMb, currentRamMb));
    const nextGpus = nextCap.availGpus > 0 ? Math.min(nextCap.availGpus, currentGpuCount) : 0;
    const nextMinVram = nextCap.availGpuVramMb >= 512 ? 512 : 0;
    const nextVram =
      nextGpus > 0 && nextCap.availGpuVramMb >= 512
        ? Math.max(
            nextMinVram,
            Math.min(
              nextCap.availGpuVramMb,
              currentGpuVramMb > 0
                ? currentGpuVramMb
                : snapMemoryMb(nextCap.availGpuVramMb * 0.5, nextCap.availGpuVramMb),
            ),
          )
        : undefined;
    onChange({
      cpuCores: nextCores,
      memoryMb: nextRam,
      ...(nextGpus > 0 ? { gpuCount: nextGpus } : {}),
      ...(nextVram ? { gpuMemoryMb: nextVram } : {}),
      ...(nextMachineId ? { machineId: nextMachineId } : {}),
    });
  };

  const isPresetActive = (share: number) => {
    if (exhausted) return false;
    const preset = buildPresetAllocation(cap, share, pinnedMachineId, cap.availGpus > 0);
    if (currentCores !== preset.cpuCores || currentRamMb !== preset.memoryMb) return false;
    if (cap.availGpus > 0) {
      if (currentGpuCount !== (preset.gpuCount ?? 0)) return false;
      if (cap.availGpuVramMb >= 512 && currentGpuVramMb !== (preset.gpuMemoryMb ?? 0)) return false;
    }
    return true;
  };

  const reservedSummary =
    cap.claimedRunCount > 0
      ? Api.formatResourceAllocation({
          ...(cap.claimedCores > 0 ? { cpuCores: cap.claimedCores } : {}),
          ...(cap.claimedRamMb > 0 ? { memoryMb: cap.claimedRamMb } : {}),
          ...(cap.claimedGpus > 0 ? { gpuCount: cap.claimedGpus } : {}),
          ...(cap.claimedGpuVramMb > 0 ? { gpuMemoryMb: cap.claimedGpuVramMb } : {}),
        })
      : "";

  const machineSelectId = `${idPrefix}-machine`;
  const cpuRangeId = `${idPrefix}-cpu-range`;
  const cpuNumId = `${idPrefix}-cpu-num`;
  const ramRangeId = `${idPrefix}-ram-range`;
  const ramNumId = `${idPrefix}-ram-num`;
  const gpuLabelId = `${idPrefix}-gpu-label`;
  const gpuSelectId = `${idPrefix}-gpu-select`;
  const vramRangeId = `${idPrefix}-vram-range`;
  const vramNumId = `${idPrefix}-vram-num`;
  const gpuCounts = Array.from({ length: cap.availGpus + 1 }, (_, i) => i);
  const sliderCls =
    "h-1.5 min-w-0 flex-1 cursor-pointer accent-brand-accent disabled:cursor-not-allowed disabled:opacity-50";

  return (
    <section
      aria-label="Compute allocation"
      className={
        compact
          ? "flex flex-col gap-3 rounded-lg border border-border bg-sidebar p-3.5 text-sm"
          : "flex max-w-[720px] flex-col gap-4 rounded-lg border border-border bg-sidebar p-4 text-sm"
      }
    >
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="font-semibold text-foreground">Compute allocation</span>
            <span className="text-xs text-quiet">{cap.sourceLabel}</span>
          </div>
          <fieldset
            aria-label="Share presets"
            className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
          >
            {SHARE_PRESETS.map((preset) => {
              const active = isPresetActive(preset.share);
              return (
                <P.Button
                  key={preset.label}
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={controlsDisabled}
                  aria-pressed={active}
                  onClick={() =>
                    onChange(
                      buildPresetAllocation(cap, preset.share, pinnedMachineId, cap.availGpus > 0),
                    )
                  }
                  className={
                    active
                      ? "border-brand-accent bg-brand-accent-tint text-brand-accent hover:bg-brand-accent-tint"
                      : "bg-background text-soft hover:text-foreground"
                  }
                >
                  {preset.label}
                </P.Button>
              );
            })}
          </fieldset>
        </div>
        {reservedSummary && (
          <p className="text-xs text-quiet tabular-nums">
            {reservedSummary} reserved by {cap.claimedRunCount}{" "}
            {cap.claimedRunCount === 1 ? "open run" : "open runs"}
          </p>
        )}
      </div>

      {exhausted && (
        <p
          role="status"
          className="rounded-md border border-needs-edge bg-needs-card px-3 py-2 text-xs text-needs"
        >
          {onlineMachines.length > 1 && !pinnedMachineId
            ? "All compute across online machines is allocated to open runs. Close a run or add another machine."
            : "All compute on this machine is allocated to open runs. Close a run or add another machine."}
        </p>
      )}

      {onlineMachines.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={machineSelectId} className="text-xs font-semibold text-foreground">
            Target machine
          </label>
          <P.NativeSelect
            id={machineSelectId}
            size={compact ? "sm" : "default"}
            disabled={disabled}
            value={pinnedMachineId ?? ""}
            onChange={(e) => onMachineChange(e.target.value)}
            className="w-full [&_select]:bg-background"
          >
            <P.NativeSelectOption value="">Any matching machine (automatic)</P.NativeSelectOption>
            {onlineMachines.map((m) => {
              const summary = Api.formatMachineResources(Api.summarizeMachineResources(m.devices));
              const mCap = resolveCapacity(machines, fallbackDevices, m.machineId, runs);
              const detail =
                mCap.claimedRunCount > 0
                  ? `${mCap.availCores}/${mCap.totalCores} cores · ${Api.formatMemoryMb(mCap.availRamMb) || "0 MiB"} avail.`
                  : summary;
              return (
                <P.NativeSelectOption key={m.machineId} value={m.machineId}>
                  {detail ? `${m.name} — ${detail}` : m.name}
                </P.NativeSelectOption>
              );
            })}
          </P.NativeSelect>
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={cpuRangeId} className="text-xs font-semibold text-foreground">
              CPU cores
            </label>
            <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
              {cap.availCores < cap.totalCores
                ? `${currentCores} / ${cap.availCores} of ${cap.totalCores} ${cap.totalCores === 1 ? "core" : "cores"}`
                : `${currentCores} / ${cap.availCores} ${cap.availCores === 1 ? "core" : "cores"}`}
            </P.Badge>
          </div>
          <div className="flex items-center gap-3">
            <input
              id={cpuRangeId}
              type="range"
              min={cap.availCores > 0 ? 1 : 0}
              max={cap.availCores}
              step={1}
              value={currentCores}
              disabled={controlsDisabled || cap.availCores <= 1}
              onChange={(e) => emit({ cpuCores: Number(e.target.value) })}
              className={sliderCls}
            />
            <NumericField
              id={cpuNumId}
              ariaLabel="CPU cores count"
              value={currentCores}
              min={cap.availCores > 0 ? 1 : 0}
              max={cap.availCores}
              step={1}
              integer
              disabled={controlsDisabled || cap.availCores <= 1}
              onCommit={(n) => emit({ cpuCores: n })}
            />
            <span className="w-9 text-xs text-quiet">{currentCores === 1 ? "core" : "cores"}</span>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={ramRangeId} className="text-xs font-semibold text-foreground">
              RAM
            </label>
            <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
              {cap.availRamMb < cap.totalRamMb
                ? `${formatGiB(currentRamGiB)} / ${formatGiB(maxRamGiB)} of ${formatGiB(totalRamGiB)} GiB`
                : `${formatGiB(currentRamGiB)} / ${formatGiB(maxRamGiB)} GiB`}
            </P.Badge>
          </div>
          <div className="flex items-center gap-3">
            <input
              id={ramRangeId}
              type="range"
              min={minRamGiB}
              max={maxRamGiB}
              step={ramStep}
              value={currentRamGiB}
              disabled={controlsDisabled || maxRamGiB <= minRamGiB}
              onChange={(e) => setRamFromGiB(Number(e.target.value))}
              className={sliderCls}
            />
            <NumericField
              id={ramNumId}
              ariaLabel="RAM allocation in GiB"
              value={currentRamGiB}
              min={minRamGiB}
              max={maxRamGiB}
              step={ramStep}
              disabled={controlsDisabled || maxRamGiB <= minRamGiB}
              onCommit={setRamFromGiB}
            />
            <span className="w-9 text-xs text-quiet">GiB</span>
          </div>
        </div>

        {cap.totalGpus >= 1 && (
          <>
            <P.Separator />
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                {cap.availGpus > 4 ? (
                  <label htmlFor={gpuSelectId} className="text-xs font-semibold text-foreground">
                    GPUs
                  </label>
                ) : (
                  <span id={gpuLabelId} className="text-xs font-semibold text-foreground">
                    GPUs
                  </span>
                )}
                <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
                  {cap.availGpus < cap.totalGpus
                    ? `${currentGpuCount} / ${cap.availGpus} of ${cap.totalGpus} ${cap.totalGpus === 1 ? "GPU" : "GPUs"}`
                    : `${currentGpuCount} / ${cap.availGpus} ${cap.availGpus === 1 ? "GPU" : "GPUs"}`}
                </P.Badge>
              </div>
              {cap.availGpus <= 4 ? (
                <fieldset
                  aria-labelledby={gpuLabelId}
                  className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
                >
                  {gpuCounts.map((count) => {
                    const active = currentGpuCount === count;
                    return (
                      <P.Button
                        key={`gpu-${count}`}
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={controlsDisabled || cap.availGpus === 0}
                        aria-pressed={active}
                        onClick={() => setGpuCount(count)}
                        className={
                          active
                            ? "border-brand-accent bg-brand-accent-tint text-brand-accent hover:bg-brand-accent-tint"
                            : "bg-background text-soft hover:text-foreground"
                        }
                      >
                        {count === 0 ? "0 (CPU only)" : `${count} ${count === 1 ? "GPU" : "GPUs"}`}
                      </P.Button>
                    );
                  })}
                </fieldset>
              ) : (
                <P.NativeSelect
                  id={gpuSelectId}
                  size={compact ? "sm" : "default"}
                  disabled={controlsDisabled}
                  value={String(currentGpuCount)}
                  onChange={(e) => setGpuCount(Number(e.target.value))}
                  className="w-full [&_select]:bg-background"
                >
                  {gpuCounts.map((count) => (
                    <P.NativeSelectOption key={`gpu-opt-${count}`} value={String(count)}>
                      {count === 0 ? "0 (CPU only)" : `${count} ${count === 1 ? "GPU" : "GPUs"}`}
                    </P.NativeSelectOption>
                  ))}
                </P.NativeSelect>
              )}
            </div>

            {currentGpuCount >= 1 && cap.availGpuVramMb >= 512 && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={vramRangeId} className="text-xs font-semibold text-foreground">
                    {currentGpuCount > 1 ? "GPU memory (VRAM / GPU)" : "GPU memory (VRAM)"}
                  </label>
                  <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
                    {cap.availGpuVramMb < cap.totalGpuVramMb
                      ? `${formatGiB(currentVramGiB)} / ${formatGiB(maxVramGiB)} of ${formatGiB(totalVramGiB)} GiB`
                      : `${formatGiB(currentVramGiB)} / ${formatGiB(maxVramGiB)} GiB`}
                  </P.Badge>
                </div>
                <div className="flex items-center gap-3">
                  <input
                    id={vramRangeId}
                    type="range"
                    min={minVramGiB}
                    max={maxVramGiB}
                    step={vramStep}
                    value={currentVramGiB}
                    disabled={controlsDisabled || maxVramGiB <= minVramGiB}
                    onChange={(e) => setVramFromGiB(Number(e.target.value))}
                    className={sliderCls}
                  />
                  <NumericField
                    id={vramNumId}
                    ariaLabel="GPU memory allocation in GiB"
                    value={currentVramGiB}
                    min={minVramGiB}
                    max={maxVramGiB}
                    step={vramStep}
                    disabled={controlsDisabled || maxVramGiB <= minVramGiB}
                    onCommit={setVramFromGiB}
                  />
                  <span className="w-9 text-xs text-quiet">GiB</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {!cap.detected && (
        <p className="text-xs text-quiet">
          No online machine detected yet — using default limits until a runner connects.
        </p>
      )}
    </section>
  );
}
