import { z } from "zod";

export type JetStreamName = "EVENTS" | "JOBS" | "LIVE";
export type JetStreamRetention = "limits" | "workqueue";
export type JetStreamStorage = "file" | "memory";
export type JetStreamDiscard = "old" | "new";
export type JetStreamCompression = "none" | "s2";

export type JetStreamStreamSpec = {
  readonly name: JetStreamName;
  readonly subjects: readonly string[];
  readonly retention: JetStreamRetention;
  readonly storage: JetStreamStorage;
  readonly discard: JetStreamDiscard;
  readonly discardNewPerSubject?: boolean;
  readonly compression?: JetStreamCompression;
  readonly maxAgeNs: number;
  readonly maxBytes?: number;
  readonly maxMsgsPerSubject?: number;
  readonly maxMsgSizeBytes?: number;
  readonly duplicateWindowNs?: number;
  readonly allowDirect?: boolean;
  readonly allowAtomic?: boolean;
};

const HOUR_NS = 3600 * 1e9;
const WEEK_NS = 7 * 24 * HOUR_NS;
export const MAX_JOB_PAYLOAD_BYTES = 1_048_576 as const;

export const JETSTREAM_STREAMS = {
  EVENTS: {
    name: "EVENTS",
    subjects: ["t.run.*.ev.*", "t.run.*.attempt.*", "t.run.*.need.*", "t.machine.*.ev.*"],
    retention: "limits",
    storage: "file",
    compression: "s2",
    discard: "new",
    maxAgeNs: 0,
    allowDirect: true,
    allowAtomic: true,
  },
  JOBS: {
    name: "JOBS",
    subjects: ["t.machine.*.job.dispatch", "t.machine.*.ctrl.dispatch", "t.machine.*.job.result"],
    retention: "workqueue",
    storage: "file",
    discard: "new",
    discardNewPerSubject: true,
    maxAgeNs: WEEK_NS,
    maxMsgsPerSubject: 256,
    duplicateWindowNs: WEEK_NS,
    maxMsgSizeBytes: MAX_JOB_PAYLOAD_BYTES,
  },
  LIVE: {
    name: "LIVE",
    subjects: ["t.run.*.live.*", "t.machine.*.job.*.live", "t.need.*.live", "t.live.*.*"],
    retention: "limits",
    storage: "file",
    discard: "old",
    maxAgeNs: HOUR_NS,
    maxBytes: 256 * 1024 * 1024,
    maxMsgsPerSubject: 1000,
  },
} as const satisfies Readonly<Record<JetStreamName, JetStreamStreamSpec>>;

export const CORE_NATS_SUBJECTS = {
  heartbeat: "t.machine.*.hb",
  cancel: "t.machine.*.cancel",
} as const;

export const NS_PER_SEC = 1_000_000_000 as const;
export const NATS_DEFAULT_DUPLICATE_WINDOW_SEC = 120 as const;
export const MAX_STREAM_AGE_SEC = 315_360_000 as const; // 10y
export const MAX_DUPLICATE_WINDOW_SEC = 2_592_000 as const; // 30d
export const MIN_MSG_SIZE_BYTES = 1_024 as const;
export const MAX_MSG_SIZE_BYTES = 67_108_864 as const; // 64 MiB
export const IMMUTABLE_STREAM_FIELDS = ["name", "retention", "storage", "subjects"] as const;
export const MUTABLE_STREAM_FIELDS = [
  "maxAgeSec",
  "maxBytes",
  "maxMsgsPerSubject",
  "maxMsgSizeBytes",
  "discard",
  "discardNewPerSubject",
  "duplicateWindowSec",
  "compression",
] as const;

const IMMUTABLE_SET: ReadonlySet<string> = new Set(IMMUTABLE_STREAM_FIELDS);
const [KIB, MIB, GIB, TIB] = [1_024, 1_048_576, 1_073_741_824, 1024 ** 4] as const;

export type NormalizedStreamConfig = Readonly<{
  name: JetStreamName;
  subjects: readonly string[];
  retention: JetStreamRetention;
  storage: JetStreamStorage;
  discard: JetStreamDiscard;
  discardNewPerSubject: boolean;
  compression: JetStreamCompression;
  maxAgeSec: number; // 0 = unlimited
  maxBytes: number; // -1 = unlimited
  maxMsgsPerSubject: number; // -1 = unlimited
  maxMsgSizeBytes: number; // -1 = server default
  duplicateWindowSec: number; // 0 = NATS 2m default (120s)
}>;

export type StreamOverridePatch = Readonly<
  Partial<Pick<NormalizedStreamConfig, (typeof MUTABLE_STREAM_FIELDS)[number]>>
>;

export type StreamConfigDiffEntry = Readonly<{
  field: keyof StreamOverridePatch;
  before: number | string | boolean;
  after: number | string | boolean;
}>;

export type ValidateStreamOverrideInput = Readonly<{
  name: JetStreamName;
  patch: StreamOverridePatch;
  currentEffective: NormalizedStreamConfig;
  currentBytes?: number;
  serverMaxPayloadBytes?: number;
  allowHistoryDiscard?: boolean;
}>;

export type ValidateStreamOverrideResult = Readonly<{
  ok: boolean;
  errors: readonly string[];
  warnings: readonly string[];
  effective: NormalizedStreamConfig;
  diff: readonly StreamConfigDiffEntry[];
}>;
export type StreamOverrideValidationResult = ValidateStreamOverrideResult;

const nonZeroInt = () =>
  z
    .number()
    .int()
    .min(-1)
    .refine((v) => v !== 0, "Use -1 for unlimited");

export const StreamOverridePatchSchema = z
  .object({
    maxAgeSec: z
      .number()
      .int()
      .min(0)
      .max(MAX_STREAM_AGE_SEC)
      .optional()
      .describe("Maximum message retention age in seconds (0 for unlimited, up to 10 years)."),
    maxBytes: nonZeroInt()
      .optional()
      .describe("Maximum total stream size in bytes (-1 for unlimited)."),
    maxMsgsPerSubject: nonZeroInt()
      .optional()
      .describe("Maximum retained messages per subject (-1 for unlimited)."),
    maxMsgSizeBytes: z
      .number()
      .int()
      .refine(
        (v) => v === -1 || (v >= MIN_MSG_SIZE_BYTES && v <= MAX_MSG_SIZE_BYTES),
        "Must be -1 (server default) or 1 KiB..64 MiB",
      )
      .optional()
      .describe("Maximum single message size in bytes (-1 for server default, or 1 KiB–64 MiB)."),
    discard: z
      .enum(["old", "new"])
      .optional()
      .describe("Overflow policy when stream limits are reached (old or new)."),
    discardNewPerSubject: z
      .boolean()
      .optional()
      .describe("Apply discard-new limits independently per subject."),
    duplicateWindowSec: z
      .number()
      .int()
      .min(0)
      .max(MAX_DUPLICATE_WINDOW_SEC)
      .optional()
      .describe(
        "Deduplication tracking window in seconds (0 for NATS 120s default, up to 30 days).",
      ),
    compression: z
      .enum(["none", "s2"])
      .optional()
      .describe("On-disk stream storage compression algorithm (none or s2)."),
  })
  .strict()
  .describe("Mutable JetStream stream configuration overrides.");

const normLim = (v: number | undefined) => (v === undefined || v === 0 ? -1 : v);
const nsToSec = (ns: number | undefined) => (ns && ns > 0 ? Math.round(ns / NS_PER_SEC) : 0);
const tightened = (b: number, a: number, unlim: 0 | -1) => a > 0 && (b === unlim || a < b);

export function normalizeStreamSpec(spec: JetStreamStreamSpec): NormalizedStreamConfig {
  return {
    name: spec.name,
    subjects: [...spec.subjects],
    retention: spec.retention,
    storage: spec.storage,
    discard: spec.discard,
    discardNewPerSubject: spec.discardNewPerSubject ?? false,
    compression: spec.compression ?? "none",
    maxAgeSec: nsToSec(spec.maxAgeNs),
    maxBytes: normLim(spec.maxBytes),
    maxMsgsPerSubject: normLim(spec.maxMsgsPerSubject),
    maxMsgSizeBytes: normLim(spec.maxMsgSizeBytes),
    duplicateWindowSec: nsToSec(spec.duplicateWindowNs),
  };
}

export function mergeStreamOverride(
  base: NormalizedStreamConfig,
  override: StreamOverridePatch,
): NormalizedStreamConfig {
  return {
    name: base.name,
    subjects: [...base.subjects],
    retention: base.retention,
    storage: base.storage,
    discard: override.discard ?? base.discard,
    discardNewPerSubject: override.discardNewPerSubject ?? base.discardNewPerSubject,
    compression: override.compression ?? base.compression,
    maxAgeSec: override.maxAgeSec ?? base.maxAgeSec,
    maxBytes: override.maxBytes ?? base.maxBytes,
    maxMsgsPerSubject: override.maxMsgsPerSubject ?? base.maxMsgsPerSubject,
    maxMsgSizeBytes: override.maxMsgSizeBytes ?? base.maxMsgSizeBytes,
    duplicateWindowSec: override.duplicateWindowSec ?? base.duplicateWindowSec,
  };
}

export function diffStreamConfig(
  before: NormalizedStreamConfig,
  after: NormalizedStreamConfig,
): readonly StreamConfigDiffEntry[] {
  return MUTABLE_STREAM_FIELDS.flatMap((field) =>
    before[field] !== after[field] ? [{ field, before: before[field], after: after[field] }] : [],
  );
}

function formatPatchIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys" && "keys" in issue && Array.isArray(issue.keys)) {
    const keys = issue.keys as string[];
    const imm = keys.filter((k) => IMMUTABLE_SET.has(k));
    const unk = keys.filter((k) => !IMMUTABLE_SET.has(k));
    const parts = [
      ...(imm.length ? [`Immutable stream field(s) cannot be modified: ${imm.join(", ")}.`] : []),
      ...(unk.length ? [`Unknown override field(s): ${unk.join(", ")}.`] : []),
    ];
    if (parts.length) return parts.join(" ");
  }
  return `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`;
}

export function validateStreamOverride(
  input: ValidateStreamOverrideInput,
): ValidateStreamOverrideResult {
  const parsed = StreamOverridePatchSchema.safeParse(input.patch);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(formatPatchIssue),
      warnings: [],
      effective: input.currentEffective,
      diff: [],
    };
  }
  const patch = parsed.data as StreamOverridePatch;
  const cur = input.currentEffective;
  const eff = mergeStreamOverride(cur, patch);
  const diff = diffStreamConfig(cur, eff);
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (cond: boolean, msg: string) => cond && errors.push(msg);

  fail(input.name !== cur.name, `Stream name mismatch: "${input.name}" vs "${cur.name}".`);
  fail(eff.maxBytes === 0, "maxBytes cannot be 0; use -1 for unlimited.");
  fail(eff.maxMsgsPerSubject === 0, "maxMsgsPerSubject cannot be 0; use -1 for unlimited.");
  fail(eff.maxMsgSizeBytes === 0, "maxMsgSizeBytes cannot be 0; use -1 for server default.");
  if (eff.maxAgeSec > 0) {
    fail(
      eff.duplicateWindowSec > eff.maxAgeSec,
      `duplicateWindowSec (${formatDurationSec(eff.duplicateWindowSec)}) cannot exceed maxAgeSec (${formatDurationSec(eff.maxAgeSec)}) (NATS error 10052).`,
    );
    fail(
      eff.duplicateWindowSec === 0 && eff.maxAgeSec < NATS_DEFAULT_DUPLICATE_WINDOW_SEC,
      `maxAgeSec (${eff.maxAgeSec}s) < NATS ${NATS_DEFAULT_DUPLICATE_WINDOW_SEC}s default duplicate window when duplicateWindowSec=0; set duplicateWindowSec <= ${eff.maxAgeSec}.`,
    );
  }
  fail(
    eff.discardNewPerSubject && (eff.discard !== "new" || eff.maxMsgsPerSubject <= 0),
    'discardNewPerSubject requires discard="new" and positive maxMsgsPerSubject.',
  );
  if (eff.maxMsgSizeBytes > 0) {
    if (input.serverMaxPayloadBytes !== undefined) {
      fail(
        eff.maxMsgSizeBytes > input.serverMaxPayloadBytes,
        `maxMsgSizeBytes (${formatBytes(eff.maxMsgSizeBytes)}) exceeds server.maxPayloadBytes (${formatBytes(input.serverMaxPayloadBytes)}); raise max_payload in deploy/nats.conf.`,
      );
    } else if (eff.maxMsgSizeBytes > MAX_JOB_PAYLOAD_BYTES) {
      warnings.push(
        `Server max_payload is unavailable; maxMsgSizeBytes (${formatBytes(eff.maxMsgSizeBytes)}) exceeds default 1 MiB max_payload.`,
      );
    }
  }

  if (input.name === "EVENTS") {
    fail(
      eff.maxMsgSizeBytes > 0 && eff.maxMsgSizeBytes < 64 * KIB,
      "EVENTS.maxMsgSizeBytes must be -1 or >= 64 KiB.",
    );
    fail(
      eff.maxAgeSec > 0 && eff.maxAgeSec < 3_600,
      "EVENTS.maxAgeSec must be 0 or >= 1h (3600s).",
    );
    fail(
      eff.maxBytes > 0 && input.currentBytes !== undefined && eff.maxBytes < input.currentBytes,
      `EVENTS.maxBytes (${formatBytes(eff.maxBytes)}) cannot be below current stream bytes (${formatBytes(input.currentBytes ?? 0)}).`,
    );
    fail(
      eff.discard === "new" && (eff.maxBytes > 0 || eff.maxMsgsPerSubject > 0),
      'Finite maxBytes/maxMsgsPerSubject on EVENTS with discard="new" risks PG/NATS split-brain; set discard="old" + allowHistoryDiscard=true.',
    );
    fail(
      (patch.discard === "old" || (patch.maxAgeSec !== undefined && patch.maxAgeSec > 0)) &&
        input.allowHistoryDiscard !== true,
      'EVENTS discard="old" or maxAgeSec > 0 requires allowHistoryDiscard=true.',
    );
    const purges =
      tightened(cur.maxAgeSec, eff.maxAgeSec, 0) ||
      (eff.discard === "old" &&
        (tightened(cur.maxBytes, eff.maxBytes, -1) ||
          tightened(cur.maxMsgsPerSubject, eff.maxMsgsPerSubject, -1) ||
          (cur.discard !== "old" && (eff.maxBytes > 0 || eff.maxMsgsPerSubject > 0))));
    if (purges)
      warnings.push(
        "Tightening EVENTS limits causes NATS JetStream to immediately purge excess messages (Postgres thermite_events stays source of truth).",
      );
  } else if (input.name === "JOBS") {
    fail(eff.discard !== "new", 'JOBS.discard is locked to "new".');
    fail(!eff.discardNewPerSubject, "JOBS.discardNewPerSubject is locked to true.");
    fail(
      eff.maxMsgSizeBytes > 0 && eff.maxMsgSizeBytes < MAX_JOB_PAYLOAD_BYTES,
      "JOBS.maxMsgSizeBytes must be -1 or >= 1 MiB.",
    );
    fail(eff.maxBytes > 0 && eff.maxBytes < 16 * MIB, "JOBS.maxBytes must be -1 or >= 16 MiB.");
    fail(
      eff.maxMsgsPerSubject <= 0 || eff.maxMsgsPerSubject < 16,
      "JOBS.maxMsgsPerSubject must be >= 16 (-1 forbidden).",
    );
    fail(eff.duplicateWindowSec < 60, "JOBS.duplicateWindowSec must be >= 60s (cannot be 0).");
    if (eff.maxMsgSizeBytes > MAX_JOB_PAYLOAD_BYTES) {
      warnings.push(
        "JOBS.maxMsgSizeBytes > 1 MiB, but Control/Runner currently cap job JSON at 1 MiB (MAX_JOB_PAYLOAD_BYTES).",
      );
    }
  } else if (input.name === "LIVE") {
    fail(eff.discard !== "old", 'LIVE.discard is locked to "old".');
    fail(eff.discardNewPerSubject, "LIVE.discardNewPerSubject is locked to false.");
    fail(
      eff.maxAgeSec === 0 || eff.maxAgeSec < 60 || eff.maxAgeSec > 7 * 86_400,
      "LIVE.maxAgeSec must be 60s..7d (0 forbidden).",
    );
    fail(
      eff.maxBytes <= 0 || eff.maxBytes < 16 * MIB || eff.maxBytes > 16 * GIB,
      "LIVE.maxBytes must be 16 MiB..16 GiB (-1 forbidden).",
    );
    fail(
      eff.maxMsgsPerSubject <= 0 || eff.maxMsgsPerSubject < 100,
      "LIVE.maxMsgsPerSubject must be >= 100 (-1 forbidden).",
    );
    fail(
      eff.maxMsgSizeBytes > 0 && eff.maxMsgSizeBytes < 64 * KIB,
      "LIVE.maxMsgSizeBytes must be -1 or >= 64 KiB.",
    );
    if (
      tightened(cur.maxAgeSec, eff.maxAgeSec, 0) ||
      tightened(cur.maxBytes, eff.maxBytes, -1) ||
      tightened(cur.maxMsgsPerSubject, eff.maxMsgsPerSubject, -1)
    ) {
      warnings.push(
        "Tightening LIVE limits causes NATS JetStream to immediately purge excess messages.",
      );
    }
  }

  if (eff.compression !== cur.compression) {
    warnings.push(
      input.name === "LIVE" && eff.compression === "s2"
        ? "Enabling s2 compression on LIVE adds CPU overhead on high-churn live logs and applies to newly written blocks only."
        : `Changing compression (${cur.compression} -> ${eff.compression}) applies to newly written blocks only; existing blocks are not rewritten.`,
    );
  }
  return { ok: errors.length === 0, errors, warnings, effective: eff, diff };
}

const mkUnits = (groups: readonly (readonly [number, ...string[]])[]) =>
  Object.fromEntries(groups.flatMap(([n, ...ks]) => ks.map((k) => [k, n])));
const DUR_UNITS: Record<string, number> = mkUnits([
  [1, "s", "sec", "secs"],
  [60, "m", "min", "mins"],
  [3_600, "h", "hr", "hrs"],
  [86_400, "d", "day", "days"],
  [604_800, "w", "wk", "wks"],
  [31_536_000, "y", "yr", "yrs"],
]);
const BYTE_UNITS = [
  ["TiB", TIB],
  ["GiB", GIB],
  ["MiB", MIB],
  ["KiB", KIB],
] as const;
const BYTE_PARSE: Record<string, number> = mkUnits([
  [1, "b"],
  [KIB, "k", "kb", "kib"],
  [MIB, "m", "mb", "mib"],
  [GIB, "g", "gb", "gib"],
  [TIB, "t", "tb", "tib"],
]);

export function formatDurationSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return String(sec);
  if (sec === 0) return "Unlimited";
  const n = Math.round(sec);
  if (n % 86_400 === 0) return `${n / 86_400}d`;
  if (n % 3_600 === 0) return `${n / 3_600}h`;
  if (n % 60 === 0) return `${n / 60}m`;
  return `${n}s`;
}

export function parseDurationSec(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "unlimited") return 0;
  if (/^\d+$/.test(s)) return Number.isSafeInteger(Number(s)) ? Number(s) : null;
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(s);
  const unit = m ? DUR_UNITS[m[2] ?? ""] : undefined;
  if (!m || unit === undefined) return null;
  const total = Number(m[1]) * unit;
  const rounded = Math.round(total);
  return Number.isSafeInteger(rounded) && Math.abs(total - rounded) <= 1e-9 ? rounded : null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return String(bytes);
  if (bytes < 0) return "Unlimited";
  if (bytes === 0) return "0 B";
  for (const [unit, size] of BYTE_UNITS) {
    if (bytes >= size) {
      const v = bytes / size;
      return `${Number.isInteger(v) ? v : Number(v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2))} ${unit}`;
    }
  }
  return `${Math.round(bytes)} B`;
}

export function parseBytes(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "-1" || s === "unlimited") return -1;
  if (/^\d+$/.test(s)) return Number.isSafeInteger(Number(s)) ? Number(s) : null;
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(s);
  const u = m?.[2] ?? "";
  const mult = m ? BYTE_PARSE[u] : undefined;
  const amount = m ? Number(m[1]) : Number.NaN;
  if (
    !m ||
    mult === undefined ||
    !Number.isFinite(amount) ||
    (u === "b" && !Number.isInteger(amount))
  )
    return null;
  const total = Math.round(amount * mult);
  return Number.isSafeInteger(total) ? total : null;
}
