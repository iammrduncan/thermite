import type { ModelApplyMode, RunState } from "@thermite/core/machine";
import type { TaskScope } from "./task-scope.ts";

export interface LaneTopologyEntry {
  readonly laneId: string;
  readonly preferredMachineId?: string;
  readonly poolId?: string;
}

export interface LaneHandle {
  readonly laneId: string;
  preferredMachineId?: string;
  poolId?: string;
  readonly laneScope: TaskScope;
  /** Mutable draining flag toggled on live scale-down (`next_attempt`) and cleared on scale-back-up (`4 -> 3 -> 4`). */
  draining: boolean;
  /** Set when `ensureLaneSpawned` arrives while this lane handle is mid-exit after pausing on a Need. */
  respawnRequested?: boolean;
  activeTurn?: AbortController;
  activeTrialDone?: Promise<void>;
  done: Promise<void>;
}

export type ReconcileTopologyFn = (nextRun: RunState, applyMode?: ModelApplyMode) => void;

export type RunCoordinatorSlot =
  | { readonly state: "idle" }
  | {
      readonly state: "preparing";
      readonly runScope: TaskScope;
      readonly fallbackTurns: Map<string, AbortController>;
      pendingReconcile?: { readonly applyMode?: ModelApplyMode };
      restartQueued: boolean;
      done: Promise<void>;
    }
  | {
      readonly state: "running";
      readonly epoch: number;
      readonly runScope: TaskScope;
      readonly lanes: Map<string, LaneHandle>;
      readonly fallbackTurns: Map<string, AbortController>;
      topology: LaneTopologyEntry[];
      readonly spawnLane: (laneId: string, preferredMachineId?: string, poolId?: string) => boolean;
      readonly reconcileTopology: ReconcileTopologyFn;
      restartQueued: boolean;
      done: Promise<void>;
    }
  | {
      readonly state: "draining";
      readonly runScope: TaskScope;
      restartAfterDrain: boolean;
      done: Promise<void>;
    };

export type BootstrapSlot =
  | { readonly state: "idle" }
  | {
      readonly state: "running";
      readonly scope: TaskScope;
      restartQueued: boolean;
      done: Promise<void>;
    }
  | {
      readonly state: "draining";
      readonly scope: TaskScope;
      restartAfterDrain: boolean;
      done: Promise<void>;
    };

export function registerSlotTurn(
  slot: RunCoordinatorSlot | undefined,
  laneId?: string,
  ac = new AbortController(),
): AbortController | undefined {
  if (!slot || slot.state === "idle" || slot.state === "draining") return undefined;
  if (slot.state === "running" && laneId) {
    const lane = slot.lanes.get(laneId);
    if (lane) {
      lane.activeTurn = ac;
      return ac;
    }
  }
  slot.fallbackTurns.set(laneId ?? "__default__", ac);
  return ac;
}

export function clearSlotTurn(
  slot: RunCoordinatorSlot | undefined,
  laneId?: string,
  signal?: AbortSignal,
): void {
  if (!slot || slot.state === "idle" || slot.state === "draining") return;
  if (slot.state === "running" && laneId) {
    const lane = slot.lanes.get(laneId);
    if (lane?.activeTurn && (!signal || lane.activeTurn.signal === signal)) {
      lane.activeTurn = undefined;
    }
  }
  const key = laneId ?? "__default__";
  const fb = slot.fallbackTurns.get(key);
  if (fb && (!signal || fb.signal === signal)) {
    slot.fallbackTurns.delete(key);
  }
}

export function abortSlotTurns(
  slot: RunCoordinatorSlot | undefined,
  reason: string,
  laneIds?: readonly string[],
): void {
  if (!slot || slot.state === "idle" || slot.state === "draining") return;
  if (laneIds && laneIds.length > 0) {
    for (const lid of laneIds) {
      if (slot.state === "running") {
        slot.lanes.get(lid)?.activeTurn?.abort(reason);
      }
      slot.fallbackTurns.get(lid)?.abort(reason);
    }
    return;
  }
  if (slot.state === "running") {
    for (const lane of slot.lanes.values()) {
      lane.activeTurn?.abort(reason);
    }
  }
  for (const ac of slot.fallbackTurns.values()) {
    ac.abort(reason);
  }
}

export function setSlotTrialDone(
  slot: RunCoordinatorSlot | undefined,
  laneId: string,
  done: Promise<void> | undefined,
): void {
  if (slot?.state !== "running") return;
  const lane = slot.lanes.get(laneId);
  if (lane) lane.activeTrialDone = done;
}

export function getSlotTrialDone(
  slot: RunCoordinatorSlot | undefined,
  laneId: string,
): Promise<void> | undefined {
  return slot?.state === "running" ? slot.lanes.get(laneId)?.activeTrialDone : undefined;
}
