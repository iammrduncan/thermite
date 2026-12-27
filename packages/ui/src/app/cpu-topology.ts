import {
  buildCpuSiblingMap,
  type CpuCoreClass,
  type CpuCoreGroup,
  type CpuCoreGroupKind,
  type CpuCpusetMethod,
  type CpuSmtPolicy,
  type CpuTopology,
  formatCpuSet,
  getMachineCpuTopology,
  type ResourcePoolEntry,
  resolvePoolCpuSet,
  tryParseCpuSet,
  validateMachineCpuPools,
} from "@thermite/core/machine";
import type * as Api from "./api.ts";

export type {
  CpuCoreClass,
  CpuCoreGroup,
  CpuCoreGroupKind,
  CpuCpusetMethod,
  CpuSmtPolicy,
  CpuTopology,
};
export {
  buildCpuSiblingMap,
  formatCpuSet,
  getMachineCpuTopology,
  resolvePoolCpuSet,
  tryParseCpuSet,
  validateMachineCpuPools,
};

export function parseCpuSetInput(raw: string): {
  readonly ok: boolean;
  readonly cpus: number[];
  readonly error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, cpus: [] };
  const res = tryParseCpuSet(trimmed);
  if (!res.ok) return { ok: false, cpus: [], error: res.error };
  return { ok: true, cpus: res.cpus };
}

export function formatCpuTopologySummary(topo: CpuTopology): string {
  if (topo.hybrid) {
    const p = topo.groups.find((g) => g.kind === "p_core");
    const e = topo.groups.find((g) => g.kind === "e_core");
    const parts: string[] = [];
    if (p) parts.push(`${p.physicalCores} P-cores`);
    if (e) parts.push(`${e.physicalCores} E-cores`);
    if (parts.length > 0) {
      return `${parts.join(" + ")} · ${topo.logicalCpus} threads`;
    }
  }
  if (topo.smtEnabled) {
    return `${topo.physicalCores} physical · ${topo.logicalCpus} threads`;
  }
  return `${topo.logicalCpus} cores`;
}

export function formatCpuTopologyCompact(topo: CpuTopology): string {
  if (topo.hybrid) {
    const p = topo.groups.find((g) => g.kind === "p_core");
    const e = topo.groups.find((g) => g.kind === "e_core");
    if (p && e) return `${p.physicalCores}P + ${e.physicalCores}E · ${topo.logicalCpus} threads`;
  }
  return topo.smtEnabled
    ? `${topo.physicalCores}C / ${topo.logicalCpus}T`
    : `${topo.logicalCpus} cores`;
}

export function getCandidateCpusForClass(
  topo: CpuTopology,
  coreClass: CpuCoreClass = "any",
  smtPolicy: CpuSmtPolicy = "one_thread_per_core",
): number[] {
  return resolvePoolCpuSet({ cpuCoreClass: coreClass, cpuSmtPolicy: smtPolicy }, topo).cpus;
}

export function suggestDisjointCpuSet(opts: {
  topo: CpuTopology;
  coreClass: CpuCoreClass;
  smtPolicy: CpuSmtPolicy;
  count: number;
  usedLogicalCpus: ReadonlySet<number>;
}): { cpuSet: string; cpus: number[] } {
  const { topo, coreClass, smtPolicy, count, usedLogicalCpus } = opts;
  const sibMap = buildCpuSiblingMap(topo);
  const blocked = new Set<number>(usedLogicalCpus);
  if (smtPolicy === "one_thread_per_core") {
    for (const used of usedLogicalCpus) {
      for (const s of sibMap.get(used) ?? [used]) blocked.add(s);
    }
  }
  const candidates = getCandidateCpusForClass(topo, coreClass, smtPolicy).filter(
    (id) => !blocked.has(id),
  );
  const picked = candidates.slice(0, Math.max(1, count));
  return { cpuSet: formatCpuSet(picked), cpus: picked };
}

export function resolvePoolResolvedCpus(
  pool: ResourcePoolEntry,
  topo?: CpuTopology | null,
): { ok: boolean; cpus: number[]; error?: string } {
  if (pool.cpuSet?.trim()) {
    const parsed = tryParseCpuSet(pool.cpuSet.trim());
    if (!parsed.ok) return { ok: false, cpus: [], error: parsed.error };
    return { ok: true, cpus: parsed.cpus };
  }
  if (topo && pool.cpuCoreClass && pool.cpuCoreClass !== "any") {
    const resolved = resolvePoolCpuSet(
      {
        cpuCoreClass: pool.cpuCoreClass,
        cpuSmtPolicy: pool.cpuSmtPolicy ?? "one_thread_per_core",
      },
      topo,
    );
    const limit =
      pool.cpuCores !== undefined && pool.cpuCores > 0
        ? Math.min(resolved.cpus.length, Math.max(1, Math.round(pool.cpuCores)))
        : resolved.cpus.length;
    return { ok: true, cpus: resolved.cpus.slice(0, limit) };
  }
  return { ok: true, cpus: [] };
}

export interface UiCpuPoolValidationResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly overlappingPoolIds: ReadonlySet<string>;
  readonly invalidPoolIds: ReadonlySet<string>;
}

/**
 * Delegates all CPU pinning error & warning logic directly to `@thermite/core/machine`
 * (`validateMachineCpuPools`) and additionally tags offending `poolId`s for inline row highlights.
 */
export function validateMachineCpuPoolsUi(opts: {
  pools: readonly ResourcePoolEntry[];
  machine: Api.MachineSummary;
  mode?: "hill_climb" | "goal" | "research";
}): UiCpuPoolValidationResult {
  const { pools, machine, mode } = opts;
  const machinePools = pools.filter(
    (p) => p.machineId === undefined || p.machineId === machine.machineId,
  );
  if (machinePools.length === 0) {
    return {
      errors: [],
      warnings: [],
      overlappingPoolIds: new Set<string>(),
      invalidPoolIds: new Set<string>(),
    };
  }

  const coreResult = validateMachineCpuPools(machinePools, machine, mode ? { mode } : undefined);
  const topo = getMachineCpuTopology(machine);
  const allHostCpus = topo ? new Set(topo.groups.flatMap((g) => g.logicalCpus)) : null;
  const sibMap = buildCpuSiblingMap(topo);
  const overlappingPoolIds = new Set<string>();
  const invalidPoolIds = new Set<string>();

  const claims: Array<{
    pool: ResourcePoolEntry;
    cpus: number[];
    physicalKeys: Set<string>;
  }> = [];

  for (const p of machinePools) {
    const trimmedCpuSet = p.cpuSet?.trim() ?? "";
    const hasExplicitCpuSet = trimmedCpuSet.length > 0;
    const hasCoreClass = p.cpuCoreClass === "p_core" || p.cpuCoreClass === "e_core";
    const wantsPin = hasExplicitCpuSet || hasCoreClass;

    if (wantsPin && !topo?.cpusetEnforceable) {
      invalidPoolIds.add(p.poolId);
    }
    if (hasCoreClass && topo) {
      const classCpus = resolvePoolCpuSet({ cpuCoreClass: p.cpuCoreClass }, topo).cpus;
      if (classCpus.length === 0) invalidPoolIds.add(p.poolId);
    }
    if (hasExplicitCpuSet) {
      const parsed = tryParseCpuSet(trimmedCpuSet);
      if (!parsed.ok) {
        invalidPoolIds.add(p.poolId);
        continue;
      }
      if (allHostCpus && parsed.cpus.some((id) => !allHostCpus.has(id))) {
        invalidPoolIds.add(p.poolId);
        continue;
      }
      const physicalKeys = new Set<string>();
      for (const id of parsed.cpus) {
        const pair = sibMap.get(id) ?? [id];
        physicalKeys.add(pair.join(":"));
      }
      claims.push({ pool: p, cpus: parsed.cpus, physicalKeys });
    }
  }

  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i];
      const b = claims[j];
      if (!a || !b) continue;
      const bSet = new Set(b.cpus);
      const directOverlap = a.cpus.some((c) => bSet.has(c));
      const strictSmt =
        a.pool.cpuSmtPolicy === "one_thread_per_core" ||
        b.pool.cpuSmtPolicy === "one_thread_per_core";
      const smtOverlap =
        !directOverlap && strictSmt && [...a.physicalKeys].some((k) => b.physicalKeys.has(k));
      if (directOverlap || smtOverlap) {
        overlappingPoolIds.add(a.pool.poolId);
        overlappingPoolIds.add(b.pool.poolId);
      }
    }
  }

  return {
    errors: coreResult.errors,
    warnings: coreResult.warnings,
    overlappingPoolIds,
    invalidPoolIds,
  };
}
