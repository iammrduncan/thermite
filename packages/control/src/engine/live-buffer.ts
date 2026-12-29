type R<T> = Readonly<T>;
type Obj = Record<string, unknown>;

export const DEFAULT_LIVE_BUFFER_MAX_TURNS = 25;
export const DEFAULT_LIVE_BUFFER_MAX_BYTES = 256 * 1024;
export const DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES = 64 * 1024;
export const DEFAULT_LIVE_BUFFER_MAX_RUNS = 64;

const RUN_LIVE_SUBJECT_RE = /^t\.run\.([^.]+)\.live\.([^.]+)$/;

export type RunLiveEntry = R<{
  seq: number;
  subject: string;
  data: unknown;
  at: number;
}>;

export type RunLiveSnapshot = R<{
  runId: string;
  lastSeq: number;
  entries: readonly RunLiveEntry[];
  truncated: boolean;
  bytes: number;
}>;

export type RunLiveAppendInput = R<{
  subject: string;
  data: unknown;
  at?: number;
}>;

export type RunLiveBufferOptions = R<{
  maxTurnsPerRun?: number;
  maxBytesPerRun?: number;
  maxNonTurnBytesPerRun?: number;
  maxRuns?: number;
}>;

type DeltaObj = Obj & {
  type: "text_delta" | "reasoning_delta";
  delta: string;
};

type InternalEntry = {
  entry: RunLiveEntry;
  bytes: number;
  escapedDeltaBytes: number | null;
  lastDeltaCodeUnit: number;
  turnGroup: number | null;
  sessionId: string | null;
  laneKey: string | null;
  noisyJobChunk: boolean;
};

type RunBucket = {
  items: InternalEntry[];
  head: number;
  bytes: number;
  nonTurnBytes: number;
  noisyJobBytes: number;
  lastSeq: number;
  maxEvictedSeq: number;
  maxClippedSeq: number;
  truncated: boolean;
  activeTurnBySession: Map<string, number>;
  turnOrder: number[];
  turnLane: Map<number, string>;
};

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const isNoisyJobChunk = (subject: string, data: unknown): boolean => {
  if (!subject.endsWith(".live.job")) return false;
  if (!isObj(data)) return true;
  if (
    typeof data.stream === "string" ||
    typeof data.text === "string" ||
    typeof data.data === "string" ||
    typeof data.chunk === "string"
  ) {
    return true;
  }
  const evType = typeof data.type === "string" ? data.type : "";
  return !evType.includes(".");
};

const isDeltaObj = (v: unknown): v is DeltaObj =>
  isObj(v) &&
  (v.type === "text_delta" || v.type === "reasoning_delta") &&
  typeof v.delta === "string";

const sessionIdOf = (v: unknown): string | null =>
  isObj(v) && typeof v.sessionId === "string" && v.sessionId.length > 0 ? v.sessionId : null;

const laneKeyOf = (v: unknown): string | null => {
  if (!isObj(v)) return null;
  if (typeof v.laneId === "string" && v.laneId.length > 0) return v.laneId;
  if (typeof v.role === "string" && v.role.length > 0) return v.role;
  return null;
};

const entryByteSize = (entry: RunLiveEntry): number => {
  try {
    return Buffer.byteLength(JSON.stringify(entry), "utf8");
  } catch {
    return 128;
  }
};

function escapedJsonStringContentBytes(text: string): number {
  let allSimpleAscii = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) {
      allSimpleAscii = false;
      break;
    }
  }
  if (allSimpleAscii) return text.length;
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

function hasSplitSurrogateBoundary(lastPrevCodeUnit: number, next: string): boolean {
  if (lastPrevCodeUnit < 0xd800 || lastPrevCodeUnit > 0xdbff || next.length === 0) return false;
  const first = next.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff;
}

function lastCodeUnitOf(text: string): number {
  return text.length > 0 ? text.charCodeAt(text.length - 1) : -1;
}

function deltaEntryByteSize(
  entry: RunLiveEntry,
  data: DeltaObj,
  escapedDeltaBytes: number,
): number {
  return entryByteSize({ ...entry, data: { ...data, delta: "" } }) + escapedDeltaBytes;
}

function tailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function fitDeltaEntry(
  entry: RunLiveEntry,
  data: DeltaObj,
  maxBytes: number,
): { entry: RunLiveEntry; bytes: number; escapedDeltaBytes: number } {
  const overhead = entryByteSize({ ...entry, data: { ...data, delta: "" } });
  const maxEscapedBudget = Math.max(0, maxBytes - overhead);
  let rawBudget = Math.max(0, maxEscapedBudget - 8);
  let clipped =
    rawBudget > 4 ? `…${tailUtf8(data.delta, rawBudget - 3)}` : tailUtf8(data.delta, rawBudget);
  let escapedBytes = escapedJsonStringContentBytes(clipped);
  for (let pass = 0; pass < 4 && escapedBytes > maxEscapedBudget && rawBudget > 0; pass += 1) {
    const ratio = maxEscapedBudget / Math.max(1, escapedBytes);
    rawBudget = Math.max(0, Math.min(rawBudget - 1, Math.floor(rawBudget * ratio * 0.9)));
    clipped =
      rawBudget > 4 ? `…${tailUtf8(data.delta, rawBudget - 3)}` : tailUtf8(data.delta, rawBudget);
    escapedBytes = escapedJsonStringContentBytes(clipped);
  }
  const fitted: RunLiveEntry = { ...entry, data: { ...data, delta: clipped } };
  return {
    entry: fitted,
    bytes: overhead + escapedBytes,
    escapedDeltaBytes: escapedBytes,
  };
}

export function parseRunIdFromLiveSubject(subject: string): string | null {
  const m = RUN_LIVE_SUBJECT_RE.exec(subject);
  const runId = m?.[1];
  if (!runId || runId === "global") return null;
  return runId;
}

export class RunLiveBuffer {
  readonly #maxTurnsPerRun: number;
  readonly #maxBytesPerRun: number;
  readonly #maxNonTurnBytesPerRun: number;
  readonly #maxRuns: number;
  readonly #runs = new Map<string, RunBucket>();
  #seq = 0;
  #turnSeq = 0;

  constructor(opts: RunLiveBufferOptions = {}) {
    this.#maxTurnsPerRun = Math.max(
      1,
      Math.trunc(opts.maxTurnsPerRun ?? DEFAULT_LIVE_BUFFER_MAX_TURNS),
    );
    this.#maxBytesPerRun = Math.max(
      256,
      Math.trunc(opts.maxBytesPerRun ?? DEFAULT_LIVE_BUFFER_MAX_BYTES),
    );
    this.#maxNonTurnBytesPerRun = Math.max(
      0,
      Math.min(
        this.#maxBytesPerRun,
        Math.trunc(opts.maxNonTurnBytesPerRun ?? DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES),
      ),
    );
    this.#maxRuns = Math.max(1, Math.trunc(opts.maxRuns ?? DEFAULT_LIVE_BUFFER_MAX_RUNS));
  }

  #getOrCreateBucket(runId: string): RunBucket {
    const existing = this.#runs.get(runId);
    if (existing) {
      this.#runs.delete(runId);
      this.#runs.set(runId, existing);
      return existing;
    }
    const created: RunBucket = {
      items: [],
      head: 0,
      bytes: 0,
      nonTurnBytes: 0,
      noisyJobBytes: 0,
      lastSeq: 0,
      maxEvictedSeq: 0,
      maxClippedSeq: 0,
      truncated: false,
      activeTurnBySession: new Map(),
      turnOrder: [],
      turnLane: new Map(),
    };
    this.#runs.set(runId, created);
    while (this.#runs.size > this.#maxRuns) {
      const oldestKey = this.#runs.keys().next().value;
      if (oldestKey === undefined) break;
      this.#runs.delete(oldestKey);
    }
    return created;
  }

  #activeCount(bucket: RunBucket): number {
    return bucket.items.length - bucket.head;
  }

  #compactIfNeeded(bucket: RunBucket): void {
    if (bucket.head >= 64 && bucket.head * 2 >= bucket.items.length) {
      bucket.items = bucket.items.slice(bucket.head);
      bucket.head = 0;
    }
  }

  #findCoalesceTarget(
    bucket: RunBucket,
    subject: string,
    deltaType: DeltaObj["type"],
    sessionId: string | null,
  ): InternalEntry | null {
    if (bucket.head >= bucket.items.length) return null;
    if (sessionId === null) {
      const last = bucket.items[bucket.items.length - 1];
      if (
        last &&
        last.sessionId === null &&
        last.entry.subject === subject &&
        isDeltaObj(last.entry.data) &&
        last.entry.data.type === deltaType
      ) {
        return last;
      }
      return null;
    }
    for (let i = bucket.items.length - 1; i >= bucket.head; i -= 1) {
      const item = bucket.items[i];
      if (!item) continue;
      if (item.sessionId === null) return null;
      if (item.sessionId !== sessionId) continue;
      if (
        item.entry.subject === subject &&
        isDeltaObj(item.entry.data) &&
        item.entry.data.type === deltaType
      ) {
        return item;
      }
      return null;
    }
    return null;
  }

  #evictOldestTurn(bucket: RunBucket): boolean {
    if (bucket.turnOrder.length === 0) return false;
    const laneCounts = new Map<string, number>();
    for (const tg of bucket.turnOrder) {
      const lk = bucket.turnLane.get(tg);
      if (lk !== undefined) {
        laneCounts.set(lk, (laneCounts.get(lk) ?? 0) + 1);
      }
    }
    let victimIdx = -1;
    for (let i = 0; i < bucket.turnOrder.length; i += 1) {
      const tg = bucket.turnOrder[i];
      if (tg === undefined) continue;
      const lk = bucket.turnLane.get(tg);
      if (lk !== undefined && (laneCounts.get(lk) ?? 0) >= 2) {
        victimIdx = i;
        break;
      }
    }
    if (victimIdx < 0) victimIdx = 0;
    const [victimTurn] = bucket.turnOrder.splice(victimIdx, 1);
    if (victimTurn === undefined) return false;
    bucket.turnLane.delete(victimTurn);
    bucket.truncated = true;
    const kept: InternalEntry[] = [];
    let removedBytes = 0;
    for (let i = bucket.head; i < bucket.items.length; i += 1) {
      const item = bucket.items[i];
      if (!item) continue;
      if (item.turnGroup === victimTurn) {
        removedBytes += item.bytes;
        if (item.entry.seq > bucket.maxEvictedSeq) bucket.maxEvictedSeq = item.entry.seq;
      } else {
        kept.push(item);
      }
    }
    bucket.items = kept;
    bucket.head = 0;
    bucket.bytes = Math.max(0, bucket.bytes - removedBytes);
    for (const [sid, tg] of bucket.activeTurnBySession.entries()) {
      if (tg === victimTurn) bucket.activeTurnBySession.delete(sid);
    }
    if (bucket.turnOrder.length > 0) {
      while (
        bucket.head < bucket.items.length &&
        bucket.items[bucket.head]?.turnGroup === null &&
        bucket.items[bucket.head]?.noisyJobChunk
      ) {
        const dropped = bucket.items[bucket.head];
        bucket.head += 1;
        if (dropped) {
          bucket.bytes = Math.max(0, bucket.bytes - dropped.bytes);
          bucket.nonTurnBytes = Math.max(0, bucket.nonTurnBytes - dropped.bytes);
          bucket.noisyJobBytes = Math.max(0, bucket.noisyJobBytes - dropped.bytes);
          if (dropped.entry.seq > bucket.maxEvictedSeq) bucket.maxEvictedSeq = dropped.entry.seq;
        }
      }
      this.#compactIfNeeded(bucket);
    }
    return true;
  }

  #evictNonTurnToTarget(
    bucket: RunBucket,
    targetNonTurnBytes: number,
    targetTotalBytes: number,
  ): boolean {
    let remaining = this.#activeCount(bucket);
    if (remaining <= 1 || bucket.nonTurnBytes <= 0) return false;
    let simBytes = bucket.bytes;
    let simNonTurn = bucket.nonTurnBytes;
    if (simNonTurn <= targetNonTurnBytes && simBytes <= targetTotalBytes) return false;

    const dropIndices = new Set<number>();
    // Pass 1: evict noisy .job chunks first (oldest first).
    for (let i = bucket.head; i < bucket.items.length && remaining > 1; i += 1) {
      if (simNonTurn <= targetNonTurnBytes && simBytes <= targetTotalBytes) break;
      const item = bucket.items[i];
      if (!item || item.turnGroup !== null || !item.noisyJobChunk) continue;
      dropIndices.add(i);
      simBytes = Math.max(0, simBytes - item.bytes);
      simNonTurn = Math.max(0, simNonTurn - item.bytes);
      remaining -= 1;
    }
    // Pass 2: if still over target, evict remaining non-turn entries (oldest first).
    for (let i = bucket.head; i < bucket.items.length && remaining > 1; i += 1) {
      if (simNonTurn <= targetNonTurnBytes && simBytes <= targetTotalBytes) break;
      if (dropIndices.has(i)) continue;
      const item = bucket.items[i];
      if (!item || item.turnGroup !== null) continue;
      dropIndices.add(i);
      simBytes = Math.max(0, simBytes - item.bytes);
      simNonTurn = Math.max(0, simNonTurn - item.bytes);
      remaining -= 1;
    }
    if (dropIndices.size === 0) return false;

    const kept: InternalEntry[] = [];
    let removedBytes = 0;
    let removedNonTurn = 0;
    let removedNoisy = 0;
    for (let i = bucket.head; i < bucket.items.length; i += 1) {
      const item = bucket.items[i];
      if (!item) continue;
      if (dropIndices.has(i)) {
        removedBytes += item.bytes;
        removedNonTurn += item.bytes;
        if (item.noisyJobChunk) removedNoisy += item.bytes;
        if (item.entry.seq > bucket.maxEvictedSeq) bucket.maxEvictedSeq = item.entry.seq;
      } else {
        kept.push(item);
      }
    }
    bucket.items = kept;
    bucket.head = 0;
    bucket.truncated = true;
    bucket.bytes = Math.max(0, bucket.bytes - removedBytes);
    bucket.nonTurnBytes = Math.max(0, bucket.nonTurnBytes - removedNonTurn);
    bucket.noisyJobBytes = Math.max(0, bucket.noisyJobBytes - removedNoisy);
    return true;
  }

  #evictOldestItem(bucket: RunBucket): boolean {
    if (bucket.head >= bucket.items.length) return false;
    const dropped = bucket.items[bucket.head];
    bucket.head += 1;
    if (!dropped) return false;
    bucket.truncated = true;
    if (dropped.entry.seq > bucket.maxEvictedSeq) bucket.maxEvictedSeq = dropped.entry.seq;
    bucket.bytes = Math.max(0, bucket.bytes - dropped.bytes);
    if (dropped.turnGroup === null) {
      bucket.nonTurnBytes = Math.max(0, bucket.nonTurnBytes - dropped.bytes);
      if (dropped.noisyJobChunk) {
        bucket.noisyJobBytes = Math.max(0, bucket.noisyJobBytes - dropped.bytes);
      }
    } else {
      let stillPresent = false;
      for (let i = bucket.head; i < bucket.items.length; i += 1) {
        if (bucket.items[i]?.turnGroup === dropped.turnGroup) {
          stillPresent = true;
          break;
        }
      }
      if (!stillPresent) {
        const idx = bucket.turnOrder.indexOf(dropped.turnGroup);
        if (idx >= 0) bucket.turnOrder.splice(idx, 1);
        bucket.turnLane.delete(dropped.turnGroup);
        for (const [sid, tg] of bucket.activeTurnBySession.entries()) {
          if (tg === dropped.turnGroup) bucket.activeTurnBySession.delete(sid);
        }
      }
    }
    this.#compactIfNeeded(bucket);
    return true;
  }

  #enforceBounds(bucket: RunBucket): void {
    while (bucket.turnOrder.length > this.#maxTurnsPerRun) {
      if (!this.#evictOldestTurn(bucket)) break;
    }
    if (bucket.nonTurnBytes > this.#maxNonTurnBytesPerRun && this.#activeCount(bucket) > 1) {
      const nonTurnTarget =
        this.#maxNonTurnBytesPerRun > 4096
          ? Math.floor(this.#maxNonTurnBytesPerRun * 0.88)
          : this.#maxNonTurnBytesPerRun;
      this.#evictNonTurnToTarget(bucket, nonTurnTarget, this.#maxBytesPerRun);
    }
    if (bucket.bytes > this.#maxBytesPerRun && this.#activeCount(bucket) > 1) {
      const bytesTarget =
        this.#maxBytesPerRun > 4096
          ? Math.floor(this.#maxBytesPerRun * 0.88)
          : this.#maxBytesPerRun;
      if (bucket.nonTurnBytes > 0) {
        this.#evictNonTurnToTarget(bucket, this.#maxNonTurnBytesPerRun, bytesTarget);
      }
      while (bucket.bytes > this.#maxBytesPerRun && this.#activeCount(bucket) > 1) {
        if (bucket.turnOrder.length > 1) {
          if (!this.#evictOldestTurn(bucket)) break;
        } else if (!this.#evictOldestItem(bucket)) {
          break;
        }
      }
    }
  }

  append(runId: string, input: RunLiveAppendInput): RunLiveEntry {
    const bucket = this.#getOrCreateBucket(runId);
    const seq = ++this.#seq;
    const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
    const { subject, data } = input;
    bucket.lastSeq = seq;

    const sessionId = sessionIdOf(data);
    const laneKey = laneKeyOf(data);
    if (isDeltaObj(data)) {
      const target = this.#findCoalesceTarget(bucket, subject, data.type, sessionId);
      if (target && isDeltaObj(target.entry.data)) {
        const prevDelta = target.entry.data.delta;
        const mergedDelta = prevDelta + data.delta;
        const mergedData: DeltaObj = {
          ...target.entry.data,
          ...data,
          delta: mergedDelta,
        };
        let nextEntry: RunLiveEntry = {
          seq: target.entry.seq,
          subject,
          data: mergedData,
          at: target.entry.at,
        };
        let nextEscapedDeltaBytes =
          target.escapedDeltaBytes !== null &&
          !hasSplitSurrogateBoundary(target.lastDeltaCodeUnit, data.delta)
            ? target.escapedDeltaBytes + escapedJsonStringContentBytes(data.delta)
            : escapedJsonStringContentBytes(mergedDelta);
        let nextLastCodeUnit =
          data.delta.length > 0 ? lastCodeUnitOf(data.delta) : target.lastDeltaCodeUnit;
        let nextBytes = deltaEntryByteSize(nextEntry, mergedData, nextEscapedDeltaBytes);
        if (nextBytes > this.#maxBytesPerRun) {
          bucket.truncated = true;
          const trimLimit =
            this.#maxBytesPerRun > 1024
              ? Math.max(256, Math.floor(this.#maxBytesPerRun * 0.88))
              : this.#maxBytesPerRun;
          const fitted = fitDeltaEntry(nextEntry, mergedData, trimLimit);
          nextEntry = fitted.entry;
          nextBytes = fitted.bytes;
          nextEscapedDeltaBytes = fitted.escapedDeltaBytes;
          nextLastCodeUnit = lastCodeUnitOf((nextEntry.data as DeltaObj).delta);
          if (nextEntry.seq > bucket.maxClippedSeq) bucket.maxClippedSeq = nextEntry.seq;
        }
        bucket.bytes = Math.max(0, bucket.bytes - target.bytes) + nextBytes;
        if (target.turnGroup === null) {
          bucket.nonTurnBytes = Math.max(0, bucket.nonTurnBytes - target.bytes) + nextBytes;
          if (target.noisyJobChunk) {
            bucket.noisyJobBytes = Math.max(0, bucket.noisyJobBytes - target.bytes) + nextBytes;
          }
        }
        target.entry = nextEntry;
        target.bytes = nextBytes;
        target.escapedDeltaBytes = nextEscapedDeltaBytes;
        target.lastDeltaCodeUnit = nextLastCodeUnit;
        this.#enforceBounds(bucket);
        return target.entry;
      }
    }

    let turnGroup: number | null = null;
    if (sessionId !== null) {
      let existingTurn = bucket.activeTurnBySession.get(sessionId);
      if (existingTurn === undefined) {
        existingTurn = ++this.#turnSeq;
        bucket.activeTurnBySession.set(sessionId, existingTurn);
        bucket.turnOrder.push(existingTurn);
      }
      turnGroup = existingTurn;
      if (laneKey !== null && !bucket.turnLane.has(turnGroup)) {
        bucket.turnLane.set(turnGroup, laneKey);
      }
      if (isObj(data) && data.type === "turn_end") {
        bucket.activeTurnBySession.delete(sessionId);
      }
    } else if (subject.endsWith(".live.terminal")) {
      turnGroup = ++this.#turnSeq;
      bucket.turnOrder.push(turnGroup);
      if (laneKey !== null) {
        bucket.turnLane.set(turnGroup, laneKey);
      }
    }

    let entry: RunLiveEntry = { seq, subject, data, at };
    let escapedDeltaBytes: number | null = isDeltaObj(data)
      ? escapedJsonStringContentBytes(data.delta)
      : null;
    let bytes =
      escapedDeltaBytes !== null && isDeltaObj(data)
        ? deltaEntryByteSize(entry, data, escapedDeltaBytes)
        : entryByteSize(entry);
    if (bytes > this.#maxBytesPerRun) {
      bucket.truncated = true;
      if (isDeltaObj(data)) {
        const fitted = fitDeltaEntry(entry, data, this.#maxBytesPerRun);
        entry = fitted.entry;
        bytes = fitted.bytes;
        escapedDeltaBytes = fitted.escapedDeltaBytes;
        if (entry.seq > bucket.maxClippedSeq) bucket.maxClippedSeq = entry.seq;
      } else {
        const evType = isObj(data) && typeof data.type === "string" ? data.type : "truncated";
        entry = {
          seq,
          subject,
          data: {
            type: evType,
            ...(sessionId ? { sessionId } : {}),
            truncated: true,
          },
          at,
        };
        bytes = entryByteSize(entry);
        escapedDeltaBytes = null;
        if (entry.seq > bucket.maxClippedSeq) bucket.maxClippedSeq = entry.seq;
      }
    }

    const noisy = turnGroup === null && isNoisyJobChunk(subject, data);
    const lastDeltaCodeUnit = isDeltaObj(entry.data) ? lastCodeUnitOf(entry.data.delta) : -1;
    bucket.items.push({
      entry,
      bytes,
      escapedDeltaBytes,
      lastDeltaCodeUnit,
      turnGroup,
      sessionId,
      laneKey,
      noisyJobChunk: noisy,
    });
    bucket.bytes += bytes;
    if (turnGroup === null) {
      bucket.nonTurnBytes += bytes;
      if (noisy) bucket.noisyJobBytes += bytes;
    }
    this.#enforceBounds(bucket);
    return entry;
  }

  recordSubject(subject: string, data: unknown, at?: number): number | undefined {
    const runId = parseRunIdFromLiveSubject(subject);
    if (!runId) return undefined;
    this.append(runId, { subject, data, at });
    return this.#runs.get(runId)?.lastSeq;
  }

  getSnapshot(runId: string): RunLiveSnapshot {
    const bucket = this.#runs.get(runId);
    if (!bucket) {
      return { runId, lastSeq: 0, entries: [], truncated: false, bytes: 0 };
    }
    const entries: RunLiveEntry[] = [];
    for (let i = bucket.head; i < bucket.items.length; i += 1) {
      const item = bucket.items[i];
      if (item) entries.push(item.entry);
    }
    return {
      runId,
      lastSeq: bucket.lastSeq,
      entries,
      truncated: bucket.truncated,
      bytes: bucket.bytes,
    };
  }

  getSnapshotSince(runId: string, sinceSeq: number): RunLiveSnapshot {
    const since = Number.isFinite(sinceSeq) ? Math.max(0, Math.trunc(sinceSeq)) : 0;
    if (since <= 0) return this.getSnapshot(runId);
    const bucket = this.#runs.get(runId);
    if (!bucket) {
      return { runId, lastSeq: 0, entries: [], truncated: false, bytes: 0 };
    }
    // Binary search monotonically increasing entry.seq for first index with entry.seq > since.
    let lo = bucket.head;
    let hi = bucket.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midSeq = bucket.items[mid]?.entry.seq ?? 0;
      if (midSeq <= since) lo = mid + 1;
      else hi = mid;
    }
    const entries: RunLiveEntry[] = [];
    let bytes = 0;
    for (let i = lo; i < bucket.items.length; i += 1) {
      const item = bucket.items[i];
      if (!item) continue;
      entries.push(item.entry);
      bytes += item.bytes;
    }
    const truncated = bucket.maxEvictedSeq > since || bucket.maxClippedSeq > since;
    return {
      runId,
      lastSeq: bucket.lastSeq,
      entries,
      truncated,
      bytes,
    };
  }

  clear(runId: string): void {
    this.#runs.delete(runId);
  }

  clearAll(): void {
    this.#runs.clear();
  }

  stats(): R<{ runs: number; totalBytes: number }> {
    let totalBytes = 0;
    for (const bucket of this.#runs.values()) totalBytes += bucket.bytes;
    return { runs: this.#runs.size, totalBytes };
  }
}
