import type { DeviceInfo, GpuIsolationMode } from "@thermite/core/machine";
import { MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE } from "@thermite/core/machine";
import type { DeviceAllocateOptions } from "@thermite/core/plugin";

type R<T> = Readonly<T>;
type StrMap = R<Record<string, string>>;

export type FractionalTrackerOptions = R<{
  maxMilliPerDevice?: number;
  minMilliShare?: number;
  maxConcurrentPerDevice?: number;
  defaultFractionalMilli?: number;
  allowFractional?: boolean;
}>;

export type FractionalAcquireOptions = R<{
  milliShare?: number;
  exclusive?: boolean;
  isolationMode?: GpuIsolationMode;
}>;

export type DeviceTrackerSnapshot = R<{
  allocatedMilli: number;
  activeSlots: number;
  hasExclusive: boolean;
  isolationMode?: GpuIsolationMode;
}>;

export type FractionalCanAcquireResult = R<{
  ok: boolean;
  reason?: string;
  milliShare: number;
  exclusive: boolean;
}>;

export type FractionalAcquireResult = R<{
  deviceIds: readonly string[];
  env: StrMap;
  milliShare: number;
  exclusive: boolean;
  release: () => Promise<void>;
}>;

export type FractionalAllocationTracker = R<{
  busy(ids: readonly string[]): boolean;
  allocatedMilli(deviceId: string): number;
  activeSlots(deviceId: string): number;
  hasExclusive(deviceId: string): boolean;
  isolationMode(deviceId: string): GpuIsolationMode | undefined;
  snapshot(deviceId: string): DeviceTrackerSnapshot;
  canAcquire(
    ids: readonly string[],
    jobId: string,
    opts?: FractionalAcquireOptions,
  ): FractionalCanAcquireResult;
  acquire(
    ids: readonly string[],
    jobId: string,
    env: StrMap,
    opts?: FractionalAcquireOptions,
  ): FractionalAcquireResult;
}>;

type LeaseEntry = {
  token: symbol;
  milliShare: number;
  exclusive: boolean;
  isolationMode?: GpuIsolationMode;
};

export function createFractionalAllocationTracker(
  trackerOpts?: FractionalTrackerOptions,
): FractionalAllocationTracker {
  const maxMilli = trackerOpts?.maxMilliPerDevice ?? WHOLE_GPU_MILLI_SHARE;
  const minMilli = trackerOpts?.minMilliShare ?? 1;
  const maxConcurrent = trackerOpts?.maxConcurrentPerDevice ?? Number.POSITIVE_INFINITY;
  const allowFractional = trackerOpts?.allowFractional ?? true;
  const defaultFracMilli = trackerOpts?.defaultFractionalMilli ?? maxMilli;

  const leases = new Map<string, Map<string, LeaseEntry>>();

  const entriesFor = (deviceId: string) => leases.get(deviceId);

  const allocatedMilli = (deviceId: string, excludeJobId?: string): number => {
    const devMap = entriesFor(deviceId);
    if (!devMap) return 0;
    let sum = 0;
    for (const [jid, entry] of devMap) {
      if (excludeJobId !== undefined && jid === excludeJobId) continue;
      sum += entry.milliShare;
    }
    return sum;
  };

  const activeSlots = (deviceId: string, excludeJobId?: string): number => {
    const devMap = entriesFor(deviceId);
    if (!devMap) return 0;
    if (excludeJobId === undefined) return devMap.size;
    return devMap.has(excludeJobId) ? devMap.size - 1 : devMap.size;
  };

  const hasExclusive = (deviceId: string, excludeJobId?: string): boolean => {
    const devMap = entriesFor(deviceId);
    if (!devMap) return false;
    for (const [jid, entry] of devMap) {
      if (excludeJobId !== undefined && jid === excludeJobId) continue;
      if (entry.exclusive) return true;
    }
    return false;
  };

  const isolationMode = (deviceId: string): GpuIsolationMode | undefined => {
    const devMap = entriesFor(deviceId);
    if (!devMap || devMap.size === 0) return undefined;
    for (const entry of devMap.values()) {
      if (entry.isolationMode) return entry.isolationMode;
    }
    return hasExclusive(deviceId) ? "exclusive" : "unisolated_time_slice";
  };

  const resolveRequest = (
    opts?: FractionalAcquireOptions,
  ): { ok: true; milliShare: number; exclusive: boolean } | { ok: false; reason: string } => {
    const rawMilli =
      opts?.milliShare !== undefined
        ? opts.milliShare
        : opts?.exclusive === false
          ? defaultFracMilli
          : maxMilli;
    if (!Number.isFinite(rawMilli) || !Number.isInteger(rawMilli)) {
      return { ok: false, reason: `Invalid milliShare: ${String(rawMilli)}` };
    }
    if (rawMilli < minMilli || rawMilli > maxMilli) {
      return {
        ok: false,
        reason: `Invalid milliShare ${rawMilli}: must be between ${minMilli} and ${maxMilli}`,
      };
    }
    const wantExclusive = opts?.exclusive ?? rawMilli >= maxMilli;
    if (!allowFractional && (!wantExclusive || rawMilli < maxMilli)) {
      return {
        ok: false,
        reason: `Fractional allocation (${rawMilli}m) is not supported on this device`,
      };
    }
    const effectiveMilli = wantExclusive ? maxMilli : rawMilli;
    return { ok: true, milliShare: effectiveMilli, exclusive: wantExclusive };
  };

  const canAcquire = (
    ids: readonly string[],
    jobId: string,
    opts?: FractionalAcquireOptions,
  ): FractionalCanAcquireResult => {
    const resolved = resolveRequest(opts);
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason, milliShare: 0, exclusive: true };
    }
    const { milliShare, exclusive } = resolved;
    const uniqueIds = [...new Set(ids)];
    for (const id of uniqueIds) {
      const usedMilli = allocatedMilli(id, jobId);
      const usedSlots = activeSlots(id, jobId);
      const existingExclusive = hasExclusive(id, jobId);

      if (existingExclusive) {
        return {
          ok: false,
          reason: `Device ${id} busy: exclusive lease active`,
          milliShare,
          exclusive,
        };
      }
      if (exclusive && usedSlots > 0) {
        return {
          ok: false,
          reason: `Device ${id} busy: cannot acquire exclusive lease while ${usedSlots} fractional lease(s) (${usedMilli}/${maxMilli}m) are active`,
          milliShare,
          exclusive,
        };
      }
      if (usedMilli + milliShare > maxMilli) {
        return {
          ok: false,
          reason: `Device ${id} busy: requested ${milliShare}m exceeds remaining ${maxMilli - usedMilli}m (${usedMilli}/${maxMilli}m allocated)`,
          milliShare,
          exclusive,
        };
      }
      if (usedSlots + 1 > maxConcurrent) {
        return {
          ok: false,
          reason: `Device ${id} busy: max concurrent slots (${maxConcurrent}) reached`,
          milliShare,
          exclusive,
        };
      }
    }
    return { ok: true, milliShare, exclusive };
  };

  return {
    busy: (ids) => ids.some((id) => activeSlots(id) > 0),
    allocatedMilli: (id) => allocatedMilli(id),
    activeSlots: (id) => activeSlots(id),
    hasExclusive: (id) => hasExclusive(id),
    isolationMode,
    snapshot: (id) => {
      const mode = isolationMode(id);
      return {
        allocatedMilli: allocatedMilli(id),
        activeSlots: activeSlots(id),
        hasExclusive: hasExclusive(id),
        ...(mode ? { isolationMode: mode } : {}),
      };
    },
    canAcquire,
    acquire(ids, jobId, env, opts) {
      const check = canAcquire(ids, jobId, opts);
      if (!check.ok) {
        throw new Error(check.reason ?? `Device ${ids.join(",")} busy`);
      }
      const uniqueIds = [...new Set(ids)];
      const token = Symbol(jobId);
      const entry: LeaseEntry = {
        token,
        milliShare: check.milliShare,
        exclusive: check.exclusive,
        ...(opts?.isolationMode ? { isolationMode: opts.isolationMode } : {}),
      };
      for (const id of uniqueIds) {
        let devMap = leases.get(id);
        if (!devMap) {
          devMap = new Map();
          leases.set(id, devMap);
        }
        devMap.set(jobId, entry);
      }
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        for (const id of uniqueIds) {
          const devMap = leases.get(id);
          if (devMap?.get(jobId)?.token === token) {
            devMap.delete(jobId);
            if (devMap.size === 0) leases.delete(id);
          }
        }
      };
      return {
        deviceIds: [...ids],
        env,
        milliShare: check.milliShare,
        exclusive: check.exclusive,
        release,
      };
    },
  };
}

/**
 * Normalizes DeviceAllocateOptions for a target set of probed DeviceInfo entries.
 * When any target device omits `fractionalCapabilities` (or declares `supported: false`),
 * Core enforces whole-device `exclusive` mode so external plugins like `device-rocm` and
 * `device-vulkan` remain zero-break and never over-allocate.
 */
export function normalizeDeviceAllocateOptions(
  probed: readonly DeviceInfo[],
  targetIds: readonly string[],
  opts?: DeviceAllocateOptions,
): R<{ opts?: DeviceAllocateOptions; forcedExclusive: boolean }> {
  if (!opts) return { forcedExclusive: false };
  const byId = new Map(probed.map((d) => [d.id, d]));
  const targets = targetIds.length
    ? targetIds.map((id) => byId.get(id)).filter((d): d is DeviceInfo => d !== undefined)
    : [...probed];
  if (targets.length === 0) return { opts, forcedExclusive: false };
  const allSupportFractional = targets.every((d) => d.fractionalCapabilities?.supported === true);
  if (allSupportFractional) {
    return { opts, forcedExclusive: false };
  }
  const normalized: DeviceAllocateOptions = {
    ...opts,
    milliShare: WHOLE_GPU_MILLI_SHARE,
    exclusive: true,
    ...(opts.isolationPreference && opts.isolationPreference !== "exclusive"
      ? { isolationPreference: "exclusive" }
      : {}),
  };
  return { opts: normalized, forcedExclusive: true };
}

export { MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE };
