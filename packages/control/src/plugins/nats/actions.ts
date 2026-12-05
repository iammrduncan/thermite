import { defineAction } from "@thermite/core/api";
import { StreamOverridePatchSchema } from "@thermite/core/bus";
import { z } from "zod";

export { StreamOverridePatchSchema };

export const JetStreamNameSchema = z.enum(["EVENTS", "JOBS", "LIVE"]);
export const DiscardSchema = z.enum(["old", "new"]);
export const CompressionSchema = z.enum(["none", "s2"]);
export const ModeSchema = z.enum(["live", "in_memory"]);
export const OverviewSourceSchema = z.enum(["sys", "http", "js_only", "in_memory"]);
export const TelemetrySourceSchema = z.enum(["sys", "http", "unavailable", "in_memory"]);

const nonNeg = z.number().nonnegative();
const nonNegInt = z.number().int().nonnegative();

export const NormalizedStreamConfigSchema = z.object({
  name: JetStreamNameSchema,
  subjects: z.array(z.string()),
  retention: z.enum(["limits", "workqueue"]),
  storage: z.enum(["file", "memory"]),
  discard: DiscardSchema,
  discardNewPerSubject: z.boolean(),
  compression: CompressionSchema,
  maxAgeSec: nonNegInt,
  maxBytes: z.number().int().min(-1),
  maxMsgsPerSubject: z.number().int().min(-1),
  maxMsgSizeBytes: z.number().int().min(-1),
  duplicateWindowSec: nonNegInt,
});

export const DiffEntrySchema = z.object({
  field: z.string(),
  before: z.union([z.number(), z.string(), z.boolean()]),
  after: z.union([z.number(), z.string(), z.boolean()]),
});

export const AuditEntrySchema = z.object({
  id: z.string(),
  stream: JetStreamNameSchema,
  action: z.enum(["update", "reset"]),
  diff: z.array(DiffEntrySchema),
  reason: z.string().nullable(),
  actorId: z.string(),
  actorKind: z.string(),
  appliedAt: z.string(),
});

export const NatsOverviewOutputSchema = z.object({
  collectedAt: z.string(),
  mode: ModeSchema,
  source: OverviewSourceSchema,
  degradedReason: z.string().nullable(),
  server: z
    .object({
      serverId: z.string(),
      version: z.string(),
      uptimeSec: nonNeg,
      maxPayloadBytes: z.number().int().positive(),
      cpuPct: nonNeg,
      memBytes: nonNeg,
      connections: nonNegInt,
      subscriptions: nonNegInt,
      slowConsumers: nonNegInt,
      inMsgs: nonNeg,
      outMsgs: nonNeg,
      inBytes: nonNeg,
      outBytes: nonNeg,
    })
    .nullable(),
  rates: z.object({
    windowSec: z.number().nullable(),
    inMsgsPerSec: z.number().nullable(),
    outMsgsPerSec: z.number().nullable(),
    inBytesPerSec: z.number().nullable(),
    outBytesPerSec: z.number().nullable(),
  }),
  jetstream: z
    .object({
      enabled: z.boolean(),
      memoryBytes: nonNeg,
      storageBytes: nonNeg,
      maxMemoryBytes: z.number().int(),
      maxStorageBytes: z.number().int(),
      streams: nonNegInt,
      consumers: nonNegInt,
      apiTotal: nonNeg,
      apiErrors: nonNeg,
    })
    .nullable(),
  accounts: z.array(
    z.object({
      account: z.enum(["THERMITE", "SYS"]),
      activeConnections: nonNegInt,
      principals: z.array(
        z.object({
          role: z.string(),
          nkeyPrefix: z.string(),
          connected: z.boolean(),
        }),
      ),
    }),
  ),
});

export const NatsStreamsOutputSchema = z.object({
  collectedAt: z.string(),
  mode: ModeSchema,
  degradedReason: z.string().nullable(),
  streams: z.array(
    z.object({
      name: JetStreamNameSchema,
      subjects: z.array(z.string()),
      state: z.object({
        messages: nonNegInt,
        bytes: nonNegInt,
        firstSeq: nonNegInt,
        lastSeq: nonNegInt,
        consumerCount: nonNegInt,
        numSubjects: nonNegInt,
      }),
      config: NormalizedStreamConfigSchema,
      hasOverrides: z.boolean(),
      consumers: z.array(
        z.object({
          name: z.string(),
          durableName: z.string().nullable(),
          filterSubject: z.string().nullable(),
          numPending: nonNegInt,
          numAckPending: nonNegInt,
          numRedelivered: nonNegInt,
          numWaiting: nonNegInt,
          ackWaitMs: nonNeg.nullable(),
          maxDeliver: z.number().int().nullable(),
          maxAckPending: z.number().int().nullable(),
        }),
      ),
      topSubjects: z.array(z.object({ subject: z.string(), messages: nonNegInt })).optional(),
      subjectsTruncated: z.boolean().optional(),
      totalSubjects: nonNegInt.optional(),
    }),
  ),
});

export const NatsConnectionsOutputSchema = z.object({
  collectedAt: z.string(),
  mode: ModeSchema,
  source: TelemetrySourceSchema,
  degradedReason: z.string().nullable(),
  total: nonNegInt,
  truncated: z.boolean(),
  ipRedacted: z.boolean(),
  connections: z.array(
    z.object({
      cid: nonNegInt,
      name: z.string(),
      account: z.string(),
      role: z.string(),
      ip: z.string().nullable(),
      port: nonNegInt.nullable(),
      uptimeSec: nonNeg,
      pendingBytes: nonNeg,
      inMsgs: nonNeg,
      outMsgs: nonNeg,
      inBytes: nonNeg,
      outBytes: nonNeg,
      subscriptions: nonNegInt,
      tls: z.boolean(),
    }),
  ),
});

export const NatsSubscriptionsOutputSchema = z.object({
  collectedAt: z.string(),
  mode: ModeSchema,
  source: TelemetrySourceSchema,
  degradedReason: z.string().nullable(),
  total: nonNegInt,
  truncated: z.boolean(),
  numCache: nonNegInt,
  cacheHitRate: nonNeg,
  subscriptions: z.array(
    z.object({
      subject: z.string(),
      count: nonNegInt,
      queueGroups: z.array(z.string()),
    }),
  ),
});

export const NatsGetStreamConfigOutputSchema = z.object({
  stream: JetStreamNameSchema,
  mode: ModeSchema,
  serverMaxPayloadBytes: z.number().int().positive().nullable(),
  defaults: NormalizedStreamConfigSchema,
  overrides: StreamOverridePatchSchema,
  effective: NormalizedStreamConfigSchema,
  live: NormalizedStreamConfigSchema.nullable(),
  hasOverrides: z.boolean(),
  immutableFields: z.array(z.string()),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  recentAudit: z.array(AuditEntrySchema),
});

export const NatsStreamMutationOutputSchema = z.object({
  stream: JetStreamNameSchema,
  dryRun: z.boolean(),
  applied: z.boolean(),
  diff: z.array(DiffEntrySchema),
  warnings: z.array(z.string()),
  effective: NormalizedStreamConfigSchema,
  auditId: z.string().nullable(),
});

export const NATS_PLUGIN_ACTIONS = {
  overview: defineAction({
    name: "nats.overview",
    summary: "Inspect NATS server health, JetStream usage, throughput rates, and principal status.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/overview" },
    mcp: { readOnly: true },
    input: z.object({
      sampleMs: z.number().int().min(0).max(2_000).optional(),
    }),
    output: NatsOverviewOutputSchema,
  }),
  streams: defineAction({
    name: "nats.streams",
    summary:
      "List JetStream streams, state counters, durable consumers, and optional top subjects.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/streams" },
    mcp: { readOnly: true },
    input: z.object({
      stream: JetStreamNameSchema.optional(),
      includeSubjects: z.boolean().optional(),
      maxSubjects: z.number().int().min(1).max(200).optional(),
    }),
    output: NatsStreamsOutputSchema,
  }),
  connections: defineAction({
    name: "nats.connections",
    summary: "Inspect active NATS client connections with role mapping and IP redaction.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/connections" },
    mcp: { readOnly: true },
    input: z.object({
      limit: z.number().int().min(1).max(200).optional(),
      sort: z.enum(["in_msgs", "out_msgs", "pending", "uptime"]).optional(),
    }),
    output: NatsConnectionsOutputSchema,
  }),
  subscriptions: defineAction({
    name: "nats.subscriptions",
    summary: "Inspect THERMITE account subject subscriptions with optional prefix filtering.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/subscriptions" },
    mcp: { readOnly: true },
    input: z.object({
      prefix: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: NatsSubscriptionsOutputSchema,
  }),
  getStreamConfig: defineAction({
    name: "nats.get_stream_config",
    summary:
      "Read defaults, persisted overrides, effective/live config, and audit history for a stream.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/streams/:stream/config" },
    mcp: { readOnly: true },
    input: z.object({ stream: JetStreamNameSchema }),
    output: NatsGetStreamConfigOutputSchema,
  }),
  updateStreamConfig: defineAction({
    name: "nats.update_stream_config",
    summary:
      "Validate (dryRun) or apply guarded retention and scaling overrides to a JetStream stream.",
    capability: "nats:configure",
    idempotent: true,
    http: { method: "PATCH", path: "/v1/plugins/nats/streams/:stream/config" },
    mcp: { destructive: true },
    input: z.object({
      stream: JetStreamNameSchema,
      patch: StreamOverridePatchSchema,
      dryRun: z.boolean().optional(),
      allowHistoryDiscard: z.boolean().optional(),
      reason: z.string().max(500).optional(),
    }),
    output: NatsStreamMutationOutputSchema,
  }),
  resetStreamConfig: defineAction({
    name: "nats.reset_stream_config",
    summary: "Preview (dryRun) or reset a JetStream stream back to canonical Thermite defaults.",
    capability: "nats:configure",
    idempotent: true,
    http: { method: "POST", path: "/v1/plugins/nats/streams/:stream/reset" },
    mcp: { destructive: true },
    input: z.object({
      stream: JetStreamNameSchema,
      dryRun: z.boolean().optional(),
      reason: z.string().max(500).optional(),
    }),
    output: NatsStreamMutationOutputSchema,
  }),
} as const;

export type NatsOverviewOutput = z.output<typeof NatsOverviewOutputSchema>;
export type NatsStreamsOutput = z.output<typeof NatsStreamsOutputSchema>;
export type NatsConnectionsOutput = z.output<typeof NatsConnectionsOutputSchema>;
export type NatsSubscriptionsOutput = z.output<typeof NatsSubscriptionsOutputSchema>;
export type NatsGetStreamConfigOutput = z.output<typeof NatsGetStreamConfigOutputSchema>;
export type NatsStreamMutationOutput = z.output<typeof NatsStreamMutationOutputSchema>;
export type NatsAuditEntry = z.output<typeof AuditEntrySchema>;
