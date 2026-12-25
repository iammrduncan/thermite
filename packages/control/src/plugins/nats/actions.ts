import { defineAction } from "@thermite/core/api";
import { StreamOverridePatchSchema } from "@thermite/core/bus";
import { z } from "zod";

export { StreamOverridePatchSchema };

export const JetStreamNameSchema = z
  .enum(["EVENTS", "JOBS", "LIVE"])
  .describe("Canonical Thermite JetStream stream name (EVENTS, JOBS, or LIVE).");
export const DiscardSchema = z
  .enum(["old", "new"])
  .describe(
    "Stream discard policy when limits are reached (old evicts oldest; new rejects writes).",
  );
export const CompressionSchema = z
  .enum(["none", "s2"])
  .describe("JetStream block storage compression algorithm (none or s2).");
export const ModeSchema = z
  .enum(["live", "in_memory"])
  .describe("NATS bus runtime mode (live NATS server or in_memory test bus).");
export const OverviewSourceSchema = z
  .enum(["sys", "http", "js_only", "in_memory"])
  .describe("Telemetry source used to collect NATS server overview metrics.");
export const TelemetrySourceSchema = z
  .enum(["sys", "http", "unavailable", "in_memory"])
  .describe("Telemetry source used for connection and subscription inspection.");

const NatsStreamOverridePatchSchema = z
  .object({
    maxAgeSec: StreamOverridePatchSchema.shape.maxAgeSec.describe(
      "Maximum message retention age in seconds (0 for unlimited; bounded per stream policy).",
    ),
    maxBytes: StreamOverridePatchSchema.shape.maxBytes.describe(
      "Maximum total stream size in bytes (-1 for unlimited).",
    ),
    maxMsgsPerSubject: StreamOverridePatchSchema.shape.maxMsgsPerSubject.describe(
      "Maximum retained messages per subject (-1 for unlimited).",
    ),
    maxMsgSizeBytes: StreamOverridePatchSchema.shape.maxMsgSizeBytes.describe(
      "Maximum single message payload size in bytes (-1 for server default, or 1 KiB..64 MiB).",
    ),
    discard: StreamOverridePatchSchema.shape.discard.describe(
      "Discard policy when limits are hit (old or new).",
    ),
    discardNewPerSubject: StreamOverridePatchSchema.shape.discardNewPerSubject.describe(
      "Apply discard=new per individual subject rather than across the whole stream.",
    ),
    duplicateWindowSec: StreamOverridePatchSchema.shape.duplicateWindowSec.describe(
      "Message deduplication tracking window in seconds (0 uses the 120s NATS default).",
    ),
    compression: StreamOverridePatchSchema.shape.compression.describe(
      "On-disk storage compression applied to newly written blocks (none or s2).",
    ),
  })
  .strict()
  .describe(
    "Partial set of mutable JetStream retention and sizing overrides to validate or apply.",
  );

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
  collectedAt: z.string().describe("ISO-8601 timestamp when telemetry was collected."),
  mode: ModeSchema,
  source: OverviewSourceSchema,
  degradedReason: z
    .string()
    .nullable()
    .describe("Reason telemetry is partial or unavailable, or null when healthy."),
  server: z
    .object({
      serverId: z.string().describe("Unique NATS server ID."),
      version: z.string().describe("Running NATS server version."),
      uptimeSec: nonNeg.describe("NATS server uptime in seconds."),
      maxPayloadBytes: z.number().int().positive().describe("Configured server max_payload limit."),
      cpuPct: nonNeg.describe("Current NATS server CPU utilization percentage."),
      memBytes: nonNeg.describe("NATS server resident memory in bytes."),
      connections: nonNegInt.describe("Active client connection count."),
      subscriptions: nonNegInt.describe("Total active subject subscriptions."),
      slowConsumers: nonNegInt.describe("Cumulative slow-consumer count."),
      inMsgs: nonNeg.describe("Total inbound messages processed."),
      outMsgs: nonNeg.describe("Total outbound messages delivered."),
      inBytes: nonNeg.describe("Total inbound bytes processed."),
      outBytes: nonNeg.describe("Total outbound bytes delivered."),
    })
    .nullable()
    .describe("NATS server runtime health metrics, or null when unavailable."),
  rates: z
    .object({
      windowSec: z.number().nullable().describe("Sampling interval in seconds, if sampled."),
      inMsgsPerSec: z.number().nullable().describe("Inbound messages per second."),
      outMsgsPerSec: z.number().nullable().describe("Outbound messages per second."),
      inBytesPerSec: z.number().nullable().describe("Inbound bytes per second."),
      outBytesPerSec: z.number().nullable().describe("Outbound bytes per second."),
    })
    .describe("Computed throughput rates over the optional sampling window."),
  jetstream: z
    .object({
      enabled: z.boolean().describe("Whether JetStream is enabled on the server."),
      memoryBytes: nonNeg.describe("Current JetStream memory usage in bytes."),
      storageBytes: nonNeg.describe("Current JetStream disk storage usage in bytes."),
      maxMemoryBytes: z.number().int().describe("Configured JetStream memory ceiling in bytes."),
      maxStorageBytes: z.number().int().describe("Configured JetStream storage ceiling in bytes."),
      streams: nonNegInt.describe("Active JetStream stream count."),
      consumers: nonNegInt.describe("Active JetStream consumer count."),
      apiTotal: nonNeg.describe("Total JetStream management API calls served."),
      apiErrors: nonNeg.describe("Total JetStream management API error count."),
    })
    .nullable()
    .describe("JetStream resource usage summary, or null when unavailable."),
  accounts: z
    .array(
      z.object({
        account: z.enum(["THERMITE", "SYS"]).describe("NATS account name."),
        activeConnections: nonNegInt.describe("Active connections in this account."),
        principals: z.array(
          z.object({
            role: z.string().describe("Thermite principal role (control, system, runner)."),
            nkeyPrefix: z.string().describe("Redacted Ed25519 NKey public prefix."),
            connected: z.boolean().describe("Whether the principal is currently connected."),
          }),
        ),
      }),
    )
    .describe("Per-account connection counts and principal connectivity."),
});

export const NatsStreamsOutputSchema = z.object({
  collectedAt: z.string().describe("ISO-8601 collection timestamp."),
  mode: ModeSchema,
  degradedReason: z.string().nullable().describe("Degraded telemetry reason, or null."),
  streams: z
    .array(
      z.object({
        name: JetStreamNameSchema,
        subjects: z.array(z.string()).describe("Subject filters bound to this stream."),
        state: z.object({
          messages: nonNegInt.describe("Current stored message count."),
          bytes: nonNegInt.describe("Current stored byte size."),
          firstSeq: nonNegInt.describe("Lowest sequence number retained."),
          lastSeq: nonNegInt.describe("Highest sequence number stored."),
          consumerCount: nonNegInt.describe("Number of active consumers."),
          numSubjects: nonNegInt.describe("Distinct subjects currently stored."),
        }),
        config: NormalizedStreamConfigSchema,
        hasOverrides: z.boolean().describe("Whether custom retention/sizing overrides are active."),
        consumers: z.array(
          z.object({
            name: z.string().describe("Consumer name."),
            durableName: z.string().nullable().describe("Durable consumer name, if durable."),
            filterSubject: z
              .string()
              .nullable()
              .describe("Subject filter applied by the consumer."),
            numPending: nonNegInt.describe("Messages waiting to be delivered."),
            numAckPending: nonNegInt.describe("Delivered messages awaiting acknowledgement."),
            numRedelivered: nonNegInt.describe("Messages currently redelivered."),
            numWaiting: nonNegInt.describe("Pull requests currently waiting."),
            ackWaitMs: nonNeg.nullable().describe("Ack wait timeout in milliseconds."),
            maxDeliver: z.number().int().nullable().describe("Maximum redelivery attempts."),
            maxAckPending: z.number().int().nullable().describe("Maximum unacknowledged messages."),
          }),
        ),
        topSubjects: z
          .array(z.object({ subject: z.string(), messages: nonNegInt }))
          .optional()
          .describe("Top active subjects when includeSubjects=true."),
        subjectsTruncated: z
          .boolean()
          .optional()
          .describe("True when total subjects exceeded maxSubjects."),
        totalSubjects: nonNegInt.optional().describe("Total distinct subject count in the stream."),
      }),
    )
    .describe("Inspected JetStream streams."),
});

export const NatsConnectionsOutputSchema = z.object({
  collectedAt: z.string().describe("ISO-8601 collection timestamp."),
  mode: ModeSchema,
  source: TelemetrySourceSchema,
  degradedReason: z.string().nullable().describe("Degraded telemetry reason, or null."),
  total: nonNegInt.describe("Total active connections matching the query."),
  truncated: z.boolean().describe("True when additional connections exceeded limit."),
  ipRedacted: z.boolean().describe("True when client IP addresses are redacted."),
  connections: z
    .array(
      z.object({
        cid: nonNegInt.describe("NATS connection ID."),
        name: z.string().describe("Client-reported connection name."),
        account: z.string().describe("Authenticated NATS account."),
        role: z.string().describe("Mapped Thermite role."),
        ip: z.string().nullable().describe("Client IP address, or null when redacted."),
        port: nonNegInt.nullable().describe("Client TCP port, or null when redacted."),
        uptimeSec: nonNeg.describe("Connection duration in seconds."),
        pendingBytes: nonNeg.describe("Pending outbound bytes buffered for this client."),
        inMsgs: nonNeg.describe("Messages received from this client."),
        outMsgs: nonNeg.describe("Messages sent to this client."),
        inBytes: nonNeg.describe("Bytes received from this client."),
        outBytes: nonNeg.describe("Bytes sent to this client."),
        subscriptions: nonNegInt.describe("Active subscriptions held by this client."),
        tls: z.boolean().describe("Whether the connection is encrypted with TLS."),
      }),
    )
    .describe("Active NATS client connections."),
});

export const NatsSubscriptionsOutputSchema = z.object({
  collectedAt: z.string().describe("ISO-8601 collection timestamp."),
  mode: ModeSchema,
  source: TelemetrySourceSchema,
  degradedReason: z.string().nullable().describe("Degraded telemetry reason, or null."),
  total: nonNegInt.describe("Total matching subscriptions."),
  truncated: z.boolean().describe("True when results were capped by limit."),
  numCache: nonNegInt.describe("Number of cached subject routing entries."),
  cacheHitRate: nonNeg.describe("Subject routing cache hit rate (0-1)."),
  subscriptions: z
    .array(
      z.object({
        subject: z.string().describe("Subscribed NATS subject or wildcard pattern."),
        count: nonNegInt.describe("Number of subscribers matching this subject."),
        queueGroups: z.array(z.string()).describe("Queue group names attached to this subject."),
      }),
    )
    .describe("Active THERMITE account subject subscriptions."),
});

export const NatsGetStreamConfigOutputSchema = z.object({
  stream: JetStreamNameSchema,
  mode: ModeSchema,
  serverMaxPayloadBytes: z
    .number()
    .int()
    .positive()
    .nullable()
    .describe("Live NATS server max_payload ceiling in bytes, if known."),
  defaults: NormalizedStreamConfigSchema.describe("Canonical Thermite default stream config."),
  overrides: StreamOverridePatchSchema.describe("Persisted user override patch."),
  effective: NormalizedStreamConfigSchema.describe(
    "Merged effective config (defaults + overrides).",
  ),
  live: NormalizedStreamConfigSchema.nullable().describe(
    "Current live JetStream server configuration, or null if unreachable.",
  ),
  hasOverrides: z.boolean().describe("True when one or more overrides differ from defaults."),
  immutableFields: z.array(z.string()).describe("Stream fields that cannot be mutated live."),
  updatedAt: z.string().nullable().describe("ISO-8601 timestamp of the last override update."),
  updatedBy: z.string().nullable().describe("Principal ID that applied the last override."),
  recentAudit: z.array(AuditEntrySchema).describe("Recent configuration change audit log entries."),
});

export const NatsStreamMutationOutputSchema = z.object({
  stream: JetStreamNameSchema,
  dryRun: z.boolean().describe("True when changes were validated only without applying."),
  applied: z.boolean().describe("True when overrides were persisted and applied to JetStream."),
  diff: z.array(DiffEntrySchema).describe("Field-level before/after configuration diff."),
  warnings: z.array(z.string()).describe("Non-fatal operational warnings (e.g. history purge)."),
  effective: NormalizedStreamConfigSchema.describe("Resulting effective stream configuration."),
  auditId: z.string().nullable().describe("Recorded audit entry ID, or null on dryRun/no-op."),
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
      sampleMs: z
        .number()
        .int()
        .min(0)
        .max(2_000)
        .optional()
        .describe(
          "Optional sampling interval in milliseconds (0-2000) to compute message/byte rates.",
        ),
    }),
    output: NatsOverviewOutputSchema.describe(
      "NATS server telemetry, message throughput rates, JetStream usage, and account status.",
    ),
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
      stream: JetStreamNameSchema.optional().describe("Optional single stream name to inspect."),
      includeSubjects: z
        .boolean()
        .optional()
        .describe("Include top active subjects and message counts for each stream."),
      maxSubjects: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "Maximum number of top subjects returned per stream when includeSubjects is true.",
        ),
    }),
    output: NatsStreamsOutputSchema.describe(
      "JetStream stream states, configs, durable consumers, and optional subject breakdown.",
    ),
  }),
  connections: defineAction({
    name: "nats.connections",
    summary: "Inspect active NATS client connections with role mapping and IP redaction.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/connections" },
    mcp: { readOnly: true },
    input: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of active connections to return (1-200)."),
      sort: z
        .enum(["in_msgs", "out_msgs", "pending", "uptime"])
        .optional()
        .describe(
          "Sort order for returned client connections (in_msgs, out_msgs, pending, or uptime).",
        ),
    }),
    output: NatsConnectionsOutputSchema.describe(
      "Active NATS client connections with mapped roles and redaction indicators.",
    ),
  }),
  subscriptions: defineAction({
    name: "nats.subscriptions",
    summary: "Inspect THERMITE account subject subscriptions with optional prefix filtering.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/subscriptions" },
    mcp: { readOnly: true },
    input: z.object({
      prefix: z
        .string()
        .max(256)
        .optional()
        .describe("Optional NATS subject prefix filter (e.g. t.machine.)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Maximum number of subject subscriptions to return (1-500)."),
    }),
    output: NatsSubscriptionsOutputSchema.describe(
      "Active subject subscriptions, queue groups, and routing cache statistics.",
    ),
  }),
  getStreamConfig: defineAction({
    name: "nats.get_stream_config",
    summary:
      "Read defaults, persisted overrides, effective/live config, and audit history for a stream.",
    capability: "nats:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/nats/streams/:stream/config" },
    mcp: { readOnly: true },
    input: z.object({
      stream: JetStreamNameSchema.describe("JetStream stream name whose config to inspect."),
    }),
    output: NatsGetStreamConfigOutputSchema.describe(
      "Stream default, override, effective, and live configurations with recent audit entries.",
    ),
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
      stream: JetStreamNameSchema.describe("JetStream stream name to update."),
      patch: NatsStreamOverridePatchSchema,
      dryRun: z
        .boolean()
        .optional()
        .describe("Validate and compute config diff/warnings without applying changes."),
      allowHistoryDiscard: z
        .boolean()
        .optional()
        .describe("Explicitly acknowledge history eviction when tightening EVENTS retention."),
      reason: z
        .string()
        .max(500)
        .optional()
        .describe("Optional operator rationale recorded in the NATS stream audit log."),
    }),
    output: NatsStreamMutationOutputSchema.describe(
      "Validation diff, warnings, resulting effective config, and audit entry ID.",
    ),
  }),
  resetStreamConfig: defineAction({
    name: "nats.reset_stream_config",
    summary: "Preview (dryRun) or reset a JetStream stream back to canonical Thermite defaults.",
    capability: "nats:configure",
    idempotent: true,
    http: { method: "POST", path: "/v1/plugins/nats/streams/:stream/reset" },
    mcp: { destructive: true },
    input: z.object({
      stream: JetStreamNameSchema.describe("JetStream stream name to reset to canonical defaults."),
      dryRun: z
        .boolean()
        .optional()
        .describe("Preview diff and warnings without resetting the stream."),
      reason: z
        .string()
        .max(500)
        .optional()
        .describe("Optional operator rationale recorded in the audit log."),
    }),
    output: NatsStreamMutationOutputSchema.describe(
      "Reset diff, warnings, restored effective config, and audit entry ID.",
    ),
  }),
} as const;

export type NatsOverviewOutput = z.output<typeof NatsOverviewOutputSchema>;
export type NatsStreamsOutput = z.output<typeof NatsStreamsOutputSchema>;
export type NatsConnectionsOutput = z.output<typeof NatsConnectionsOutputSchema>;
export type NatsSubscriptionsOutput = z.output<typeof NatsSubscriptionsOutputSchema>;
export type NatsGetStreamConfigOutput = z.output<typeof NatsGetStreamConfigOutputSchema>;
export type NatsStreamMutationOutput = z.output<typeof NatsStreamMutationOutputSchema>;
export type NatsAuditEntry = z.output<typeof AuditEntrySchema>;
