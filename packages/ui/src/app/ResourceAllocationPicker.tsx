import * as P from "@iammrduncan/magnesium/primitives";
import { useId, useState } from "react";
import * as Api from "./api.ts";

const SHARE_PRESETS = [
  { label: "25%", share: 0.25 },
  { label: "50%", share: 0.5 },
  { label: "75%", share: 0.75 },
  { label: "All", share: 1 },
] as const;

type ResolvedCapacity = Readonly<{
  detected: boolean;
  maxCores: number;
  maxRamMb: number;
  maxGpus: number;
  maxGpuVramMb: number;
  sourceLabel: string;
}>;

function maxSingleGpuVramBytes(summary: Api.MachineResourceSummary): number {
  let max = 0;
  for (const g of summary.gpus) {
    if (g.memoryBytes > max) max = g.memoryBytes;
  }
  return max;
}

function resolveCapacity(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  machineId?: string,
): ResolvedCapacity {
  const online = machines.filter((m) => m.status === "online");
  const pinned = machineId ? online.find((m) => m.machineId === machineId) : undefined;

  let rawCores = 0;
  let rawRamBytes = 0;
  let rawGpus = 0;
  let rawGpuVramBytes = 0;
  let sourceLabel = "Default limits";

  if (pinned) {
    const s = Api.summarizeMachineResources(pinned.devices);
    rawCores = s.cpuCores;
    rawRamBytes = s.ramBytes;
    rawGpus = s.gpus.length;
    rawGpuVramBytes = maxSingleGpuVramBytes(s);
    sourceLabel = pinned.name;
  } else if (online.length > 0) {
    for (const m of online) {
      const s = Api.summarizeMachineResources(m.devices);
      if (s.cpuCores > rawCores) rawCores = s.cpuCores;
      if (s.ramBytes > rawRamBytes) rawRamBytes = s.ramBytes;
      if (s.gpus.length > rawGpus) rawGpus = s.gpus.length;
      const vram = maxSingleGpuVramBytes(s);
      if (vram > rawGpuVramBytes) rawGpuVramBytes = vram;
    }
    sourceLabel =
      online.length === 1 ? (online[0]?.name ?? "Online machine") : `${online.length} online`;
  } else if (fallbackDevices && fallbackDevices.length > 0) {
    const s = Api.summarizeMachineResources(fallbackDevices);
    rawCores = s.cpuCores;
    rawRamBytes = s.ramBytes;
    rawGpus = s.gpus.length;
    rawGpuVramBytes = maxSingleGpuVramBytes(s);
    sourceLabel = "This machine";
  }

  const detected = rawCores > 0 || rawRamBytes > 0 || rawGpus > 0;
  const maxCores = rawCores > 0 ? Math.min(1024, Math.max(1, Math.round(rawCores))) : 8;
  const rawRamMb = rawRamBytes > 0 ? Math.floor(rawRamBytes / 1024 ** 2) : 16 * 1024;
  const maxRamMb = Math.max(512, rawRamMb);
  const maxGpus = Math.min(64, Math.max(0, rawGpus));
  const maxGpuVramMb =
    rawGpuVramBytes > 0 ? Math.max(512, Math.floor(rawGpuVramBytes / 1024 ** 2)) : 0;

  return { detected, maxCores, maxRamMb, maxGpus, maxGpuVramMb, sourceLabel };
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
  return Math.max(0.5, Math.floor((mb / 1024) * 10) / 10);
}

function mbToDisplayGiB(mb: number, maxMb: number): number {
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
  const cpuCores =
    share >= 1
      ? cap.maxCores
      : Math.max(1, Math.min(cap.maxCores, Math.round(cap.maxCores * share)));
  const memoryMb = share >= 1 ? cap.maxRamMb : snapMemoryMb(cap.maxRamMb * share, cap.maxRamMb);
  const base: Api.ResourceAllocation = {
    cpuCores,
    memoryMb,
    ...(machineId ? { machineId } : {}),
  };
  if (includeGpu && cap.maxGpus > 0) {
    const gpuCount =
      share >= 1
        ? cap.maxGpus
        : Math.max(1, Math.min(cap.maxGpus, Math.round(cap.maxGpus * share)));
    const gpuMemoryMb =
      cap.maxGpuVramMb > 0
        ? share >= 1
          ? cap.maxGpuVramMb
          : snapMemoryMb(cap.maxGpuVramMb * share, cap.maxGpuVramMb)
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
  opts?: { includeGpu?: boolean },
): Api.ResourceAllocation {
  const cap = resolveCapacity(machines, fallbackDevices);
  return buildPresetAllocation(cap, 0.5, undefined, opts?.includeGpu ?? false);
}

export function clampResourceAllocation(
  value: Api.ResourceAllocation,
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
): Api.ResourceAllocation {
  const online = machines.filter((m) => m.status === "online");
  const validMachineId =
    value.machineId && online.some((m) => m.machineId === value.machineId)
      ? value.machineId
      : undefined;
  const cap = resolveCapacity(machines, fallbackDevices, validMachineId);
  if (!cap.detected) return value;

  let changed = validMachineId !== value.machineId;
  const cpuCores =
    value.cpuCores !== undefined
      ? Math.max(1, Math.min(cap.maxCores, Math.round(value.cpuCores)))
      : undefined;
  if (cpuCores !== value.cpuCores) changed = true;

  const minRamMb = Math.min(512, cap.maxRamMb);
  const memoryMb =
    value.memoryMb !== undefined
      ? Math.max(minRamMb, Math.min(cap.maxRamMb, Math.round(value.memoryMb)))
      : undefined;
  if (memoryMb !== value.memoryMb) changed = true;

  const gpuCount =
    value.gpuCount !== undefined && value.gpuCount > 0 && cap.maxGpus > 0
      ? Math.min(cap.maxGpus, Math.round(value.gpuCount))
      : undefined;
  if (gpuCount !== value.gpuCount) changed = true;

  const minVramMb = cap.maxGpuVramMb > 0 ? Math.min(512, cap.maxGpuVramMb) : 0;
  const gpuMemoryMb =
    gpuCount && gpuCount > 0 && cap.maxGpuVramMb > 0 && value.gpuMemoryMb !== undefined
      ? Math.max(minVramMb, Math.min(cap.maxGpuVramMb, Math.round(value.gpuMemoryMb)))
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
  value,
  onChange,
  disabled = false,
  compact = false,
}: {
  machines: readonly Api.MachineSummary[];
  fallbackDevices?: readonly Api.DeviceInfo[];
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
  const cap = resolveCapacity(machines, fallbackDevices, pinnedMachineId);

  const fallbackDefaults = buildPresetAllocation(cap, 0.5, pinnedMachineId, false);
  const currentCores = Math.max(
    1,
    Math.min(cap.maxCores, Math.round(value.cpuCores ?? fallbackDefaults.cpuCores ?? 1)),
  );
  const minRamMb = Math.min(512, cap.maxRamMb);
  const currentRamMb = Math.max(
    minRamMb,
    Math.min(cap.maxRamMb, Math.round(value.memoryMb ?? fallbackDefaults.memoryMb ?? minRamMb)),
  );
  const currentGpuCount =
    cap.maxGpus > 0 ? Math.max(0, Math.min(cap.maxGpus, Math.round(value.gpuCount ?? 0))) : 0;
  const minVramMb = cap.maxGpuVramMb > 0 ? Math.min(512, cap.maxGpuVramMb) : 0;
  const defaultVramMb =
    cap.maxGpuVramMb > 0 ? snapMemoryMb(cap.maxGpuVramMb * 0.5, cap.maxGpuVramMb) : 0;
  const currentGpuVramMb =
    currentGpuCount > 0 && cap.maxGpuVramMb > 0
      ? Math.max(
          minVramMb,
          Math.min(cap.maxGpuVramMb, Math.round(value.gpuMemoryMb ?? defaultVramMb)),
        )
      : 0;

  const maxRamGiB = mbToFloorGiB(cap.maxRamMb);
  const minRamGiB = maxRamGiB >= 2 && currentRamMb >= 1024 ? 1 : Math.min(0.5, maxRamGiB);
  const ramStep = maxRamGiB >= 64 ? 1 : 0.5;
  const currentRamGiB = mbToDisplayGiB(currentRamMb, cap.maxRamMb);

  const maxVramGiB = cap.maxGpuVramMb > 0 ? mbToFloorGiB(cap.maxGpuVramMb) : 0;
  const minVramGiB = maxVramGiB >= 2 && currentGpuVramMb >= 1024 ? 1 : Math.min(0.5, maxVramGiB);
  const vramStep = maxVramGiB >= 64 ? 1 : 0.5;
  const currentVramGiB =
    cap.maxGpuVramMb > 0 ? mbToDisplayGiB(currentGpuVramMb, cap.maxGpuVramMb) : 0;

  const emit = (patch: Partial<Api.ResourceAllocation>, clearKeys?: readonly string[]) => {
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
    const mb =
      Math.abs(gib - maxRamGiB) < 0.01
        ? cap.maxRamMb
        : Math.max(minRamMb, Math.min(cap.maxRamMb, Math.round(gib * 1024)));
    emit({ memoryMb: mb });
  };

  const setGpuCount = (count: number) => {
    const clamped = Math.max(0, Math.min(cap.maxGpus, Math.round(count)));
    if (clamped <= 0) {
      emit({}, ["gpuCount", "gpuMemoryMb"]);
      return;
    }
    const nextVram =
      cap.maxGpuVramMb > 0
        ? currentGpuVramMb > 0
          ? currentGpuVramMb
          : snapMemoryMb(cap.maxGpuVramMb * 0.5, cap.maxGpuVramMb)
        : undefined;
    emit({ gpuCount: clamped, ...(nextVram ? { gpuMemoryMb: nextVram } : {}) });
  };

  const setVramFromGiB = (gib: number) => {
    if (cap.maxGpuVramMb <= 0) return;
    const mb =
      Math.abs(gib - maxVramGiB) < 0.01
        ? cap.maxGpuVramMb
        : Math.max(minVramMb, Math.min(cap.maxGpuVramMb, Math.round(gib * 1024)));
    emit({ gpuMemoryMb: mb });
  };

  const onMachineChange = (nextId: string) => {
    const nextMachineId = nextId || undefined;
    const nextCap = resolveCapacity(machines, fallbackDevices, nextMachineId);
    const nextMinRam = Math.min(512, nextCap.maxRamMb);
    const nextCores = Math.max(1, Math.min(nextCap.maxCores, currentCores));
    const nextRam = Math.max(nextMinRam, Math.min(nextCap.maxRamMb, currentRamMb));
    const nextGpus = nextCap.maxGpus > 0 ? Math.min(nextCap.maxGpus, currentGpuCount) : 0;
    const nextMinVram = nextCap.maxGpuVramMb > 0 ? Math.min(512, nextCap.maxGpuVramMb) : 0;
    const nextVram =
      nextGpus > 0 && nextCap.maxGpuVramMb > 0
        ? Math.max(
            nextMinVram,
            Math.min(
              nextCap.maxGpuVramMb,
              currentGpuVramMb > 0
                ? currentGpuVramMb
                : snapMemoryMb(nextCap.maxGpuVramMb * 0.5, nextCap.maxGpuVramMb),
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
    const preset = buildPresetAllocation(cap, share, pinnedMachineId, cap.maxGpus > 0);
    if (currentCores !== preset.cpuCores || currentRamMb !== preset.memoryMb) return false;
    if (cap.maxGpus > 0) {
      if (currentGpuCount !== (preset.gpuCount ?? 0)) return false;
      if (cap.maxGpuVramMb > 0 && currentGpuVramMb !== (preset.gpuMemoryMb ?? 0)) return false;
    }
    return true;
  };

  const machineSelectId = `${idPrefix}-machine`;
  const cpuRangeId = `${idPrefix}-cpu-range`;
  const cpuNumId = `${idPrefix}-cpu-num`;
  const ramRangeId = `${idPrefix}-ram-range`;
  const ramNumId = `${idPrefix}-ram-num`;
  const gpuLabelId = `${idPrefix}-gpu-label`;
  const gpuSelectId = `${idPrefix}-gpu-select`;
  const vramRangeId = `${idPrefix}-vram-range`;
  const vramNumId = `${idPrefix}-vram-num`;
  const gpuCounts = Array.from({ length: cap.maxGpus + 1 }, (_, i) => i);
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
                disabled={disabled}
                aria-pressed={active}
                onClick={() =>
                  onChange(
                    buildPresetAllocation(cap, preset.share, pinnedMachineId, cap.maxGpus > 0),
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
              return (
                <P.NativeSelectOption key={m.machineId} value={m.machineId}>
                  {summary ? `${m.name} — ${summary}` : m.name}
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
              {currentCores} / {cap.maxCores} {cap.maxCores === 1 ? "core" : "cores"}
            </P.Badge>
          </div>
          <div className="flex items-center gap-3">
            <input
              id={cpuRangeId}
              type="range"
              min={1}
              max={cap.maxCores}
              step={1}
              value={currentCores}
              disabled={disabled || cap.maxCores <= 1}
              onChange={(e) => emit({ cpuCores: Number(e.target.value) })}
              className={sliderCls}
            />
            <NumericField
              id={cpuNumId}
              ariaLabel="CPU cores count"
              value={currentCores}
              min={1}
              max={cap.maxCores}
              step={1}
              integer
              disabled={disabled || cap.maxCores <= 1}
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
              {formatGiB(currentRamGiB)} / {formatGiB(maxRamGiB)} GiB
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
              disabled={disabled || maxRamGiB <= minRamGiB}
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
              disabled={disabled || maxRamGiB <= minRamGiB}
              onCommit={setRamFromGiB}
            />
            <span className="w-9 text-xs text-quiet">GiB</span>
          </div>
        </div>

        {cap.maxGpus >= 1 && (
          <>
            <P.Separator />
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                {cap.maxGpus > 4 ? (
                  <label htmlFor={gpuSelectId} className="text-xs font-semibold text-foreground">
                    GPUs
                  </label>
                ) : (
                  <span id={gpuLabelId} className="text-xs font-semibold text-foreground">
                    GPUs
                  </span>
                )}
                <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
                  {currentGpuCount} / {cap.maxGpus} {cap.maxGpus === 1 ? "GPU" : "GPUs"}
                </P.Badge>
              </div>
              {cap.maxGpus <= 4 ? (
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
                        disabled={disabled}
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
                  disabled={disabled}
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

            {currentGpuCount >= 1 && cap.maxGpuVramMb > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={vramRangeId} className="text-xs font-semibold text-foreground">
                    {currentGpuCount > 1 ? "GPU memory (VRAM / GPU)" : "GPU memory (VRAM)"}
                  </label>
                  <P.Badge variant="outline" className="bg-background font-mono tabular-nums">
                    {formatGiB(currentVramGiB)} / {formatGiB(maxVramGiB)} GiB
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
                    disabled={disabled || maxVramGiB <= minVramGiB}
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
                    disabled={disabled || maxVramGiB <= minVramGiB}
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
