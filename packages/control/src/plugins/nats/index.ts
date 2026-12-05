import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { definePluginAction } from "@thermite/core/api";
import * as B from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import * as P from "@thermite/core/plugin";
import { checkPolicyAccess } from "@thermite/core/policy";
import type { ControlBus } from "../../bus/control-bus.ts";
import { NATS_PLUGIN_ACTIONS, type NatsAuditEntry, StreamOverridePatchSchema } from "./actions.ts";
import { createNatsMonitor, type NatsPrincipalEntry, streamInfoToNormalized } from "./monitor.ts";

export * from "./actions.ts";
export * from "./monitor.ts";

export type NatsPluginDeps = Readonly<{
  bus?: ControlBus;
  natsUrl?: string;
  natsHttpUrl?: string;
  getPrincipalDirectory?: () => Promise<readonly NatsPrincipalEntry[]>;
  fetch?: typeof fetch;
  monoNow?: () => number;
  now?: () => number;
}>;

export const NATS_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8")),
);

const INIT_SQL = readFileSync(new URL("./migrations/001_init.sql", import.meta.url), "utf8");
const UI_CLIENT_URL = new URL("./ui/client.mjs", import.meta.url);
const IN_MEMORY_MUTATION_MSG = "NATS JetStream server unavailable (running on in-memory bus).";

type OverrideRow = {
  stream: string;
  overrides: unknown;
  reason: string | null;
  updated_by: string;
  updated_at: string | Date;
};

type AuditRow = {
  id: string | number;
  stream: string;
  action: string;
  diff: unknown;
  reason: string | null;
  actor_id: string;
  actor_kind: string;
  applied_at: string | Date;
};

const qSql = <T extends Record<string, unknown>>(
  sql: P.PluginSql,
  query: string,
  params?: readonly unknown[],
): Promise<T[]> => {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe().");
  return sql.unsafe<T>(query, params);
};

const runTx = <T>(sql: P.PluginSql, fn: (tx: P.PluginSql) => Promise<T>): Promise<T> =>
  sql.begin ? sql.begin(fn) : fn(sql);

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return (raw ?? fallback) as T;
}

function parseStoredPatch(raw: unknown): B.StreamOverridePatch {
  const obj = parseJson<unknown>(raw, {});
  const res = StreamOverridePatchSchema.safeParse(obj);
  return res.success ? (res.data as B.StreamOverridePatch) : {};
}

function toIso(v: string | Date | null | undefined): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v);
}

function stripDefaultOverrides(
  effective: B.NormalizedStreamConfig,
  defaults: B.NormalizedStreamConfig,
): B.StreamOverridePatch {
  const out: Record<string, unknown> = {};
  for (const field of B.MUTABLE_STREAM_FIELDS) {
    if (effective[field] !== defaults[field]) out[field] = effective[field];
  }
  return out as B.StreamOverridePatch;
}

function extractMutablePatch(cfg: B.NormalizedStreamConfig): B.StreamOverridePatch {
  return {
    maxAgeSec: cfg.maxAgeSec,
    maxBytes: cfg.maxBytes,
    maxMsgsPerSubject: cfg.maxMsgsPerSubject,
    maxMsgSizeBytes: cfg.maxMsgSizeBytes,
    discard: cfg.discard,
    discardNewPerSubject: cfg.discardNewPerSubject,
    duplicateWindowSec: cfg.duplicateWindowSec,
    compression: cfg.compression,
  };
}

function liveNeedsReconcile(
  live: B.NormalizedStreamConfig,
  target: B.NormalizedStreamConfig,
): boolean {
  for (const field of B.MUTABLE_STREAM_FIELDS) {
    if (field === "duplicateWindowSec" && target.duplicateWindowSec === 0) {
      const expectedDefault =
        target.maxAgeSec > 0
          ? Math.min(B.NATS_DEFAULT_DUPLICATE_WINDOW_SEC, target.maxAgeSec)
          : B.NATS_DEFAULT_DUPLICATE_WINDOW_SEC;
      if (live.duplicateWindowSec === 0 || live.duplicateWindowSec === expectedDefault) continue;
      return true;
    }
    if (live[field] !== target[field]) return true;
  }
  return false;
}

function denyWebPairing(viaWebPairing: boolean | undefined, action: string): void {
  if (viaWebPairing) {
    throw new ThermiteError("FORBIDDEN", `Admin action "${action}" is blocked via web pairing.`);
  }
}

const toConfigOut = (cfg: B.NormalizedStreamConfig) => ({
  ...cfg,
  subjects: [...cfg.subjects],
});

export function createNatsPlugin(deps?: NatsPluginDeps): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    for (const stmt of INIT_SQL.split(";")
      .map((s) => s.trim())
      .filter(Boolean)) {
      await qSql(t.sql, stmt);
    }

    const monitor = createNatsMonitor({
      bus: deps?.bus,
      natsUrl: deps?.natsUrl,
      natsHttpUrl: deps?.natsHttpUrl,
      getPrincipalDirectory: deps?.getPrincipalDirectory,
      fetch: deps?.fetch,
      monoNow: deps?.monoNow,
      now: deps?.now,
      signal: t.signal,
    });

    const loadAllOverrides = async (): Promise<Map<B.JetStreamName, B.StreamOverridePatch>> => {
      const rows = await qSql<OverrideRow>(
        t.sql,
        "SELECT stream, overrides, reason, updated_by, updated_at FROM stream_overrides",
      );
      const map = new Map<B.JetStreamName, B.StreamOverridePatch>();
      for (const r of rows) {
        if (r.stream === "EVENTS" || r.stream === "JOBS" || r.stream === "LIVE") {
          const patch = parseStoredPatch(r.overrides);
          if (Object.keys(patch).length > 0) map.set(r.stream, patch);
        }
      }
      return map;
    };

    const loadStreamOverrideRow = async (stream: B.JetStreamName): Promise<OverrideRow | null> => {
      const rows = await qSql<OverrideRow>(
        t.sql,
        "SELECT stream, overrides, reason, updated_by, updated_at FROM stream_overrides WHERE stream = $1",
        [stream],
      );
      return rows[0] ?? null;
    };

    const loadRecentAudit = async (stream: B.JetStreamName): Promise<NatsAuditEntry[]> => {
      const rows = await qSql<AuditRow>(
        t.sql,
        "SELECT id, stream, action, diff, reason, actor_id, actor_kind, applied_at FROM override_audit WHERE stream = $1 ORDER BY applied_at DESC, id DESC LIMIT 20",
        [stream],
      );
      return rows.map((r) => ({
        id: String(r.id),
        stream: r.stream as B.JetStreamName,
        action: r.action === "reset" ? "reset" : "update",
        diff: parseJson<NatsAuditEntry["diff"]>(r.diff, []),
        reason: r.reason ?? null,
        actorId: String(r.actor_id),
        actorKind: String(r.actor_kind),
        appliedAt: toIso(r.applied_at) ?? new Date(0).toISOString(),
      }));
    };

    // Boot reconciliation: restore persisted overrides onto live JetStream without failing startup.
    const admin = deps?.bus?.natsAdmin;
    if (admin) {
      try {
        const overrides = await loadAllOverrides();
        for (const [stream, patch] of overrides) {
          try {
            const defaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS[stream]);
            const effective = B.mergeStreamOverride(defaults, patch);
            const liveInfo = await admin.getStreamInfo(stream);
            if (liveNeedsReconcile(streamInfoToNormalized(liveInfo), effective)) {
              await admin.updateStreamConfig(stream, effective);
            }
          } catch (err) {
            t.log(
              `Warning: failed to reconcile ${stream} overrides on boot: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } catch (err) {
        t.log(
          `Warning: failed to read stream_overrides on boot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let cachedUiJs: string | null = null;
    t.route(
      "GET",
      "/ui.js",
      async () => {
        if (cachedUiJs === null) {
          cachedUiJs = await readFile(UI_CLIENT_URL, "utf8");
        }
        return {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
          body: cachedUiJs,
        };
      },
      { auth: "public" },
    );

    t.registerActions([
      definePluginAction(NATS_PLUGIN_ACTIONS.overview, async (input) =>
        monitor.getOverview(input.sampleMs ?? 0),
      ),
      definePluginAction(NATS_PLUGIN_ACTIONS.streams, async (input) =>
        monitor.getStreams({
          stream: input.stream,
          includeSubjects: input.includeSubjects ?? false,
          maxSubjects: input.maxSubjects ?? 50,
          overridesByStream: await loadAllOverrides(),
        }),
      ),
      definePluginAction(NATS_PLUGIN_ACTIONS.connections, async (input, ctx) => {
        const canSeeIp = checkPolicyAccess(ctx.grant, "nats:configure", ctx.nowMs, {
          installedPluginPrefixes: ["nats"],
          ...(ctx.auth.callerKind ? { callerKind: ctx.auth.callerKind } : {}),
        }).ok;
        return monitor.getConnections({
          limit: input.limit ?? 50,
          sort: input.sort ?? "in_msgs",
          canSeeIp,
        });
      }),
      definePluginAction(NATS_PLUGIN_ACTIONS.subscriptions, async (input) =>
        monitor.getSubscriptions({
          prefix: input.prefix,
          limit: input.limit ?? 100,
        }),
      ),
      definePluginAction(NATS_PLUGIN_ACTIONS.getStreamConfig, async (input) => {
        const [row, recentAudit, meta] = await Promise.all([
          loadStreamOverrideRow(input.stream),
          loadRecentAudit(input.stream),
          monitor.getLiveStreamMeta(input.stream),
        ]);
        const defaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS[input.stream]);
        const overrides = row ? parseStoredPatch(row.overrides) : {};
        const effective = B.mergeStreamOverride(defaults, overrides);
        return {
          stream: input.stream,
          mode: meta.mode,
          serverMaxPayloadBytes: meta.serverMaxPayloadBytes,
          defaults: toConfigOut(defaults),
          overrides: { ...overrides },
          effective: toConfigOut(effective),
          live: meta.live ? toConfigOut(meta.live) : null,
          hasOverrides: Object.keys(overrides).length > 0,
          immutableFields: [...B.IMMUTABLE_STREAM_FIELDS],
          updatedAt: row ? toIso(row.updated_at) : null,
          updatedBy: row ? String(row.updated_by) : null,
          recentAudit,
        };
      }),
      definePluginAction(NATS_PLUGIN_ACTIONS.updateStreamConfig, async (input, ctx) => {
        denyWebPairing(ctx.auth.viaWebPairing, ctx.action);
        const dryRun = input.dryRun ?? false;
        const liveAdmin = deps?.bus?.natsAdmin;
        if (!dryRun && !liveAdmin) {
          throw new ThermiteError("SERVICE_UNAVAILABLE", IN_MEMORY_MUTATION_MSG);
        }
        const [row, meta] = await Promise.all([
          loadStreamOverrideRow(input.stream),
          monitor.getLiveStreamMeta(input.stream),
        ]);
        const defaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS[input.stream]);
        const persisted = row ? parseStoredPatch(row.overrides) : {};
        const currentEffective = B.mergeStreamOverride(defaults, persisted);
        const val = B.validateStreamOverride({
          name: input.stream,
          patch: input.patch,
          currentEffective,
          ...(meta.currentBytes !== undefined ? { currentBytes: meta.currentBytes } : {}),
          ...(meta.serverMaxPayloadBytes !== null
            ? { serverMaxPayloadBytes: meta.serverMaxPayloadBytes }
            : {}),
          allowHistoryDiscard: input.allowHistoryDiscard ?? false,
        });
        if (!val.ok) {
          throw new ThermiteError("VALIDATION_ERROR", val.errors.join("; "), {
            errors: val.errors,
            warnings: val.warnings,
          });
        }
        if (dryRun) {
          return {
            stream: input.stream,
            dryRun: true,
            applied: false,
            diff: [...val.diff],
            warnings: [...val.warnings],
            effective: toConfigOut(val.effective),
            auditId: null,
          };
        }
        await (liveAdmin as NonNullable<ControlBus["natsAdmin"]>).updateStreamConfig(
          input.stream,
          val.effective,
        );
        const nextOverrides = stripDefaultOverrides(val.effective, defaults);
        const reason = input.reason?.trim() || null;
        const auditId = await runTx(t.sql, async (tx) => {
          if (Object.keys(nextOverrides).length > 0) {
            await qSql(
              tx,
              "INSERT INTO stream_overrides (stream, overrides, reason, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4, NOW()) ON CONFLICT (stream) DO UPDATE SET overrides = EXCLUDED.overrides, reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by, updated_at = NOW()",
              [input.stream, JSON.stringify(nextOverrides), reason, ctx.actor.principalId],
            );
          } else {
            await qSql(tx, "DELETE FROM stream_overrides WHERE stream = $1", [input.stream]);
          }
          const [auditRow] = await qSql<{ id: string | number }>(
            tx,
            "INSERT INTO override_audit (stream, action, diff, reason, actor_id, actor_kind, grant_id) VALUES ($1, 'update', $2::jsonb, $3, $4, $5, $6) RETURNING id",
            [
              input.stream,
              JSON.stringify(val.diff),
              reason,
              ctx.actor.principalId,
              ctx.actor.principalKind,
              ctx.actor.grantId ?? null,
            ],
          );
          return auditRow ? String(auditRow.id) : null;
        });
        return {
          stream: input.stream,
          dryRun: false,
          applied: true,
          diff: [...val.diff],
          warnings: [...val.warnings],
          effective: toConfigOut(val.effective),
          auditId,
        };
      }),
      definePluginAction(NATS_PLUGIN_ACTIONS.resetStreamConfig, async (input, ctx) => {
        denyWebPairing(ctx.auth.viaWebPairing, ctx.action);
        const dryRun = input.dryRun ?? false;
        const liveAdmin = deps?.bus?.natsAdmin;
        if (!dryRun && !liveAdmin) {
          throw new ThermiteError("SERVICE_UNAVAILABLE", IN_MEMORY_MUTATION_MSG);
        }
        const [row, meta] = await Promise.all([
          loadStreamOverrideRow(input.stream),
          monitor.getLiveStreamMeta(input.stream),
        ]);
        const defaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS[input.stream]);
        const persisted = row ? parseStoredPatch(row.overrides) : {};
        const currentEffective = B.mergeStreamOverride(defaults, persisted);
        const val = B.validateStreamOverride({
          name: input.stream,
          patch: extractMutablePatch(defaults),
          currentEffective,
          ...(meta.currentBytes !== undefined ? { currentBytes: meta.currentBytes } : {}),
          ...(meta.serverMaxPayloadBytes !== null
            ? { serverMaxPayloadBytes: meta.serverMaxPayloadBytes }
            : {}),
          allowHistoryDiscard: true,
        });
        if (dryRun) {
          return {
            stream: input.stream,
            dryRun: true,
            applied: false,
            diff: [...val.diff],
            warnings: [...val.warnings],
            effective: toConfigOut(defaults),
            auditId: null,
          };
        }
        await (liveAdmin as NonNullable<ControlBus["natsAdmin"]>).updateStreamConfig(
          input.stream,
          defaults,
        );
        const reason = input.reason?.trim() || null;
        const auditId = await runTx(t.sql, async (tx) => {
          await qSql(tx, "DELETE FROM stream_overrides WHERE stream = $1", [input.stream]);
          const [auditRow] = await qSql<{ id: string | number }>(
            tx,
            "INSERT INTO override_audit (stream, action, diff, reason, actor_id, actor_kind, grant_id) VALUES ($1, 'reset', $2::jsonb, $3, $4, $5, $6) RETURNING id",
            [
              input.stream,
              JSON.stringify(val.diff),
              reason,
              ctx.actor.principalId,
              ctx.actor.principalKind,
              ctx.actor.grantId ?? null,
            ],
          );
          return auditRow ? String(auditRow.id) : null;
        });
        return {
          stream: input.stream,
          dryRun: false,
          applied: true,
          diff: [...val.diff],
          warnings: [...val.warnings],
          effective: toConfigOut(defaults),
          auditId,
        };
      }),
    ]);

    return () => {
      monitor.dispose();
    };
  };

  return { manifest: NATS_PLUGIN_MANIFEST, setup };
}
