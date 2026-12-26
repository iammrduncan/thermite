import type { IncomingMessage, ServerResponse } from "node:http";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";
import { checkPolicyAccess, evaluatePolicy } from "@thermite/core/policy";
import { DEFAULT_PRICING_SETTINGS, type PricingSettings } from "@thermite/core/providers";
import {
  buildPlane1GitClonePath,
  EXPLORER_EXPORT_CSV_COLUMNS,
  EXPLORER_EXPORT_CSV_COLUMNS_WITH_PAYLOADS,
  EXPORT_BATCH_SIZE,
  type ExplorerExportRequest,
  ExplorerExportRequestSchema,
  type ExplorerExportTruncationNotice,
  type ExplorerViewQuerySpec,
  formatCsvRow,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogStream,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ROWS,
  type ObservabilitySettings,
  OSS_FREE_MAX_EXPORT_ROWS,
  parseLogQuery,
  resolveObservabilitySettings,
} from "@thermite/core/telemetry";
import * as A from "../auth/index.ts";
import type { ControlRecord } from "../record/index.ts";
import {
  assertRequestedScopeAllowed,
  buildTelemetryScopeContext,
  type TelemetryRunRef,
} from "./scope.ts";
import {
  createTelemetryQueryStore,
  type LogsQueryInput,
  type TelemetryQueryStore,
} from "./store.ts";
import { getExplorerViewById } from "./views.ts";

export type ExplorerExportHandlerOptions = Readonly<{
  sql: PluginSql;
  authOpts: A.AuthenticateOptions;
  rawBody: unknown;
  record?: ControlRecord;
  telemetryStore?: TelemetryQueryStore;
  getObservabilitySettings?: () => ObservabilitySettings;
  getPricingSettings?: () => PricingSettings;
  now?: () => number;
  maxBytes?: number;
  batchSize?: number;
  allowBulkExport?: boolean;
}>;

type PayloadPair = Readonly<{
  requestBody: Record<string, unknown> | null;
  responseBody: Record<string, unknown> | null;
}>;

type PayloadRow = {
  request_id: string;
  payload_mode: string;
  request_body: unknown;
  response_body: unknown;
};

function asNullableRecord(v: unknown): Record<string, unknown> | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function encodeExportCursor(entry: LogEntry): string {
  return Buffer.from(
    JSON.stringify({ atMs: entry.atMs, seq: entry.seq, id: entry.id }),
    "utf8",
  ).toString("base64url");
}

function writeChunk(res: ServerResponse, chunk: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) return Promise.resolve(false);
  const ok = res.write(chunk, "utf8");
  if (ok) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onStop);
      res.off("error", onStop);
      signal.removeEventListener("abort", onStop);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    res.once("drain", onDrain);
    res.once("close", onStop);
    res.once("error", onStop);
    signal.addEventListener("abort", onStop, { once: true });
  });
}

async function batchFetchLlmPayloads(
  sql: PluginSql,
  entries: readonly LogEntry[],
  captureMode: ObservabilitySettings["captureLlmPayloads"],
): Promise<Map<string, PayloadPair>> {
  const out = new Map<string, PayloadPair>();
  if (captureMode === "metadata_only") return out;

  const ids = [
    ...new Set(
      entries
        .filter((e) => e.source === "llm_request" && typeof e.requestId === "string" && e.requestId)
        .map((e) => e.requestId as string),
    ),
  ];
  if (ids.length === 0) return out;
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe()");

  const rows = await sql.unsafe<PayloadRow>(
    `SELECT request_id, payload_mode, request_body, response_body
     FROM thermite_llm_requests
     WHERE request_id = ANY($1::text[])`,
    [ids],
  );
  for (const r of rows) {
    if (r.payload_mode === "metadata_only") {
      out.set(r.request_id, { requestBody: null, responseBody: null });
    } else {
      out.set(r.request_id, {
        requestBody: asNullableRecord(r.request_body),
        responseBody: asNullableRecord(r.response_body),
      });
    }
  }
  return out;
}

function mergeArrayFilter<T extends string>(
  explicitArray: readonly T[] | undefined,
  explicitScalar: T | undefined,
  viewArray: readonly T[] | undefined,
): T[] | undefined {
  if (explicitArray && explicitArray.length > 0) {
    return explicitScalar
      ? [...new Set([...explicitArray, explicitScalar])]
      : [...new Set(explicitArray)];
  }
  if (explicitScalar) return [explicitScalar];
  if (viewArray && viewArray.length > 0) return [...new Set(viewArray)];
  return undefined;
}

function formatJsonlRow(
  entry: LogEntry,
  opts: Readonly<{
    includePayloads: boolean;
    payload?: PayloadPair;
    commitRef?: string | null;
  }>,
): string {
  const gitClonePath = entry.runId ? buildPlane1GitClonePath(entry.runId) : null;
  const row: Record<string, unknown> = {
    ...entry,
    gitClonePath,
    ...(opts.commitRef ? { commitRef: opts.commitRef } : {}),
    ...(opts.includePayloads
      ? {
          requestBody: opts.payload?.requestBody ?? null,
          responseBody: opts.payload?.responseBody ?? null,
        }
      : {}),
  };
  return `${JSON.stringify(row)}\n`;
}

function formatExportCsvLine(
  entry: LogEntry,
  opts: Readonly<{
    includePayloads: boolean;
    payload?: PayloadPair;
  }>,
): string {
  const gitClonePath = entry.runId ? buildPlane1GitClonePath(entry.runId) : null;
  const durationMs =
    typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
      ? entry.durationMs
      : null;
  const baseCells: readonly (string | number | boolean | null)[] = [
    entry.id,
    entry.atMs,
    entry.seq,
    entry.source,
    entry.stream,
    entry.level,
    entry.runId,
    entry.campaignId,
    entry.attemptId,
    entry.jobId,
    entry.stepId,
    entry.machineId,
    entry.laneId,
    entry.modelId,
    entry.providerId,
    entry.requestId,
    entry.outcome,
    durationMs,
    entry.message,
    gitClonePath,
  ];
  if (!opts.includePayloads) {
    return formatCsvRow(baseCells);
  }
  const reqStr =
    opts.payload?.requestBody !== null && opts.payload?.requestBody !== undefined
      ? JSON.stringify(opts.payload.requestBody)
      : null;
  const resStr =
    opts.payload?.responseBody !== null && opts.payload?.responseBody !== undefined
      ? JSON.stringify(opts.payload.responseBody)
      : null;
  return formatCsvRow([...baseCells, reqStr, resStr]);
}

/**
 * Plane 2 streaming Explorer export handler (`POST /v1/explorer/export`).
 * Enforces `A.authenticateRequest`, `evaluatePolicy` (`runs:read`), internal principal denial,
 * pre-header scope checks across explicit params and parsed `q` chips, `viaWebPairing` payload
 * blocking, O(1)-heap 500-row batch streaming with per-batch payload join, exact `50,000`-row /
 * `100 MiB` UTF-8 byte caps, RFC 4180 CSV formula neutralization, Plane 1 `gitClonePath`
 * cross-linking, and `thermite_audit` logging.
 */
export async function handleExplorerExport(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ExplorerExportHandlerOptions,
): Promise<true> {
  const { sql } = opts;
  const now = opts.now ?? Date.now;
  const getSettings = opts.getObservabilitySettings ?? (() => resolveObservabilitySettings());
  const getPricingSettings = opts.getPricingSettings ?? (() => DEFAULT_PRICING_SETTINGS);

  // 1. Authenticate & authorize BEFORE sending response headers.
  const auth = await A.authenticateRequest(req, sql, opts.authOpts);
  const access = checkPolicyAccess(auth.grant, "runs:read", auth.nowMs, {
    ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
  });
  if (!access.ok) throw new ThermiteError(access.code, access.reason);
  const grant = access.grant;

  // Collection-only grants are denied non-KB `runs:read` access up front.
  if (
    grant.scope?.collectionIds !== undefined &&
    grant.scope.runIds === undefined &&
    grant.scope.campaignIds === undefined
  ) {
    const dec = evaluatePolicy(
      grant,
      {
        capability: "runs:read",
        principalId: auth.principalId,
        ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
      },
      auth.nowMs,
    );
    if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
  }

  // 2. Validate export request payload.
  const parsed = ExplorerExportRequestSchema.safeParse(opts.rawBody ?? {});
  if (!parsed.success) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid explorer export payload.", {
      issues: parsed.error.issues,
    });
  }
  const input: ExplorerExportRequest = parsed.data;

  // 3. Block payload exports via web pairing BEFORE headers.
  if (input.includePayloads && auth.viaWebPairing === true) {
    throw new ThermiteError("FORBIDDEN", "Exporting LLM payloads is blocked via web pairing.");
  }

  const state = opts.record?.getState();
  const runsById: Readonly<Record<string, TelemetryRunRef>> = state?.runs ?? {};
  const scopeCtx = buildTelemetryScopeContext(
    grant,
    runsById,
    auth.nowMs,
    auth.callerKind,
    auth.viaWebPairing,
  );

  // 4. Resolve optional `savedViewId` with strict scope containment BEFORE headers.
  let viewSpec: ExplorerViewQuerySpec | undefined;
  if (input.savedViewId) {
    const viewLookup = await getExplorerViewById(sql, input.savedViewId, scopeCtx, runsById);
    if (viewLookup.status === "forbidden") {
      throw new ThermiteError(
        "FORBIDDEN",
        `Saved view "${input.savedViewId}" is outside grant scope.`,
      );
    }
    if (viewLookup.status === "not_found") {
      if (!scopeCtx.unrestricted) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Saved view "${input.savedViewId}" is outside grant scope.`,
        );
      }
      throw new ThermiteError("NOT_FOUND", `Saved view "${input.savedViewId}" not found.`);
    }
    viewSpec = viewLookup.view.querySpec;
  }

  // 5. Merge effective filters & validate explicit `runId`, explicit `campaignId`, AND parsed `q` chips BEFORE headers.
  const effectiveQ = input.q ?? input.query ?? viewSpec?.q;
  const effectiveRunId = input.runId ?? viewSpec?.runId;
  const effectiveCampaignId = input.campaignId ?? viewSpec?.campaignId;
  const effectiveFromMs = input.sinceMs ?? input.fromMs;
  const effectiveToMs = input.untilMs ?? input.toMs;

  if (!scopeCtx.unrestricted) {
    const requestedRunIds = new Set<string>();
    const requestedCampaignIds = new Set<string>();
    if (effectiveRunId) requestedRunIds.add(effectiveRunId);
    if (effectiveCampaignId) requestedCampaignIds.add(effectiveCampaignId);
    if (effectiveQ) {
      const parsedQ = parseLogQuery(effectiveQ);
      for (const chip of parsedQ.include) {
        if (chip.key === "runId") requestedRunIds.add(chip.value);
        if (chip.key === "campaignId") requestedCampaignIds.add(chip.value);
      }
    }

    for (const rid of requestedRunIds) {
      const run = runsById[rid];
      const dec = evaluatePolicy(
        grant,
        {
          capability: "runs:read",
          principalId: auth.principalId,
          ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
          runId: rid,
          ...(run ? { campaignId: run.campaignId } : {}),
        },
        auth.nowMs,
      );
      if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
    }
    assertRequestedScopeAllowed(
      scopeCtx,
      { runIds: requestedRunIds, campaignIds: requestedCampaignIds },
      runsById,
    );
  }

  const sources = mergeArrayFilter<LogSource>(input.sources, input.source, viewSpec?.sources);
  const streams = mergeArrayFilter<LogStream>(input.streams, input.stream, viewSpec?.streams);
  const levels = mergeArrayFilter<LogLevel>(input.levels, input.level, viewSpec?.levels);

  const baseFilter: Omit<LogsQueryInput, "cursor" | "limit"> = {
    ...(sources ? { sources } : {}),
    ...(streams ? { streams } : {}),
    ...(levels ? { levels } : {}),
    ...(effectiveRunId ? { runId: effectiveRunId } : {}),
    ...(effectiveCampaignId ? { campaignId: effectiveCampaignId } : {}),
    ...((input.attemptId ?? viewSpec?.attemptId)
      ? { attemptId: input.attemptId ?? viewSpec?.attemptId }
      : {}),
    ...((input.jobId ?? viewSpec?.jobId) ? { jobId: input.jobId ?? viewSpec?.jobId } : {}),
    ...((input.stepId ?? viewSpec?.stepId) ? { stepId: input.stepId ?? viewSpec?.stepId } : {}),
    ...((input.machineId ?? viewSpec?.machineId)
      ? { machineId: input.machineId ?? viewSpec?.machineId }
      : {}),
    ...((input.laneId ?? viewSpec?.laneId) ? { laneId: input.laneId ?? viewSpec?.laneId } : {}),
    ...((input.modelId ?? viewSpec?.modelId)
      ? { modelId: input.modelId ?? viewSpec?.modelId }
      : {}),
    ...((input.providerId ?? viewSpec?.providerId)
      ? { providerId: input.providerId ?? viewSpec?.providerId }
      : {}),
    ...((input.outcome ?? viewSpec?.outcome)
      ? { outcome: input.outcome ?? viewSpec?.outcome }
      : {}),
    ...((input.exclude ?? viewSpec?.exclude)
      ? { exclude: input.exclude ?? viewSpec?.exclude }
      : {}),
    ...(effectiveQ !== undefined ? { q: effectiveQ } : {}),
    ...(effectiveFromMs !== undefined ? { fromMs: effectiveFromMs } : {}),
    ...(effectiveToMs !== undefined ? { toMs: effectiveToMs } : {}),
    order: input.order,
    includeHistogram: false,
    buckets: 24,
  };

  const store =
    opts.telemetryStore ??
    createTelemetryQueryStore({
      sql,
      getSettings,
      getPricingSettings,
      now,
    });

  const allowBulkExport = opts.allowBulkExport === true;
  if (!allowBulkExport && input.includePayloads) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Exporting full LLM request/response payloads requires Thermite Pro (< $10M revenue) or Enterprise.",
    );
  }

  const maxAllowedRows = allowBulkExport ? MAX_EXPORT_ROWS : OSS_FREE_MAX_EXPORT_ROWS;
  const effectiveMaxRows = Math.min(maxAllowedRows, Math.max(1, Math.floor(input.maxRows)));
  const effectiveMaxBytes = Math.min(
    MAX_EXPORT_BYTES,
    Math.max(1, Math.floor(opts.maxBytes ?? MAX_EXPORT_BYTES)),
  );
  const batchSize = Math.min(
    EXPORT_BATCH_SIZE,
    Math.max(1, Math.floor(opts.batchSize ?? EXPORT_BATCH_SIZE)),
  );
  const isCsv = input.format === "csv";
  const stamp = new Date(now()).toISOString().replaceAll(":", "-").replace(/\..+$/, "Z");

  // 6. Send streaming response headers.
  res.writeHead(200, {
    "content-type": isCsv ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
    "content-disposition": `attachment; filename="thermite-explorer-${stamp}.${isCsv ? "csv" : "jsonl"}"`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-thermite-export-max-rows": String(effectiveMaxRows),
    "x-thermite-export-max-bytes": String(effectiveMaxBytes),
  });

  const ac = new AbortController();
  let aborted = false;
  const onClose = () => {
    if (!res.writableEnded) {
      aborted = true;
      ac.abort();
    }
  };
  res.on("close", onClose);
  req.on("aborted", onClose);

  let rowsWritten = 0;
  let bytesWritten = 0;
  let truncated = false;
  let truncationReason: "max_rows" | "max_bytes" | null = null;
  let lastWritten: LogEntry | null = null;
  let cursor: string | undefined;

  try {
    if (isCsv) {
      const headerCols = input.includePayloads
        ? EXPLORER_EXPORT_CSV_COLUMNS_WITH_PAYLOADS
        : EXPLORER_EXPORT_CSV_COLUMNS;
      const headerLine = formatCsvRow(headerCols);
      const headerBytes = Buffer.byteLength(headerLine, "utf8");
      if (headerBytes <= effectiveMaxBytes) {
        const ok = await writeChunk(res, headerLine, ac.signal);
        if (ok) bytesWritten += headerBytes;
        else aborted = true;
      } else {
        truncated = true;
        truncationReason = "max_bytes";
      }
    }

    while (!ac.signal.aborted && !truncated) {
      const page = await store.queryLogs(
        {
          ...baseFilter,
          limit: batchSize,
          ...(cursor ? { cursor } : {}),
        },
        scopeCtx,
      );

      if (page.entries.length === 0) break;

      const settings = getSettings();
      const payloads = input.includePayloads
        ? await batchFetchLlmPayloads(sql, page.entries, settings.captureLlmPayloads)
        : null;

      for (let i = 0; i < page.entries.length; i += 1) {
        if (ac.signal.aborted) break;
        const entry = page.entries[i];
        if (!entry) continue;

        if (rowsWritten >= effectiveMaxRows) {
          truncated = true;
          truncationReason = "max_rows";
          break;
        }

        const payload =
          input.includePayloads && entry.requestId ? payloads?.get(entry.requestId) : undefined;
        const commitRef =
          entry.attemptId && state?.attempts[entry.attemptId]?.commitRef
            ? state.attempts[entry.attemptId]?.commitRef
            : null;

        const line = isCsv
          ? formatExportCsvLine(entry, { includePayloads: input.includePayloads, payload })
          : formatJsonlRow(entry, {
              includePayloads: input.includePayloads,
              payload,
              commitRef,
            });

        const lineBytes = Buffer.byteLength(line, "utf8");
        if (bytesWritten + lineBytes > effectiveMaxBytes) {
          truncated = true;
          truncationReason = "max_bytes";
          break;
        }

        const written = await writeChunk(res, line, ac.signal);
        if (!written) {
          aborted = true;
          break;
        }

        rowsWritten += 1;
        bytesWritten += lineBytes;
        lastWritten = entry;

        // If we just hit effectiveMaxRows and more data exists in this batch or on a subsequent page,
        // mark truncated cleanly without fetching another page.
        if (rowsWritten >= effectiveMaxRows) {
          const hasMoreInBatch = i + 1 < page.entries.length;
          if (hasMoreInBatch || page.nextCursor !== null) {
            truncated = true;
            truncationReason = "max_rows";
          }
          break;
        }
      }

      if (truncated || aborted || !page.nextCursor) break;
      cursor = page.nextCursor;
    }

    if (!aborted && truncated && truncationReason && !isCsv) {
      const notice: ExplorerExportTruncationNotice = {
        _thermiteExportNotice: "truncated",
        reason: truncationReason,
        rowsWritten,
        bytesWritten,
        nextCursor: lastWritten ? encodeExportCursor(lastWritten) : null,
      };
      await writeChunk(res, `${JSON.stringify(notice)}\n`, ac.signal);
    }

    // 7. Record `thermite_audit` before closing stream so callers see the audit row immediately.
    const auditScope = {
      format: input.format,
      includePayloads: input.includePayloads,
      maxRows: effectiveMaxRows,
      maxBytes: effectiveMaxBytes,
      rowsWritten,
      bytesWritten,
      truncated,
      ...(truncationReason ? { reason: truncationReason } : {}),
      ...(aborted ? { aborted: true } : {}),
      ...(effectiveRunId ? { runId: effectiveRunId } : {}),
      ...(effectiveCampaignId ? { campaignId: effectiveCampaignId } : {}),
      ...(input.savedViewId ? { savedViewId: input.savedViewId } : {}),
    };
    await sql`
      INSERT INTO thermite_audit (at, action, capability, principal_id, principal_kind, grant_id, ok, scope)
      VALUES (
        ${new Date(auth.nowMs).toISOString()},
        'explorer.export',
        'runs:read',
        ${auth.principalId},
        ${grant.principalKind},
        ${grant.id},
        TRUE,
        ${JSON.stringify(auditScope)}::jsonb
      )
    `.catch(() => {
      // Never crash an already-started HTTP stream if audit persistence fails.
    });
  } finally {
    res.off("close", onClose);
    req.off("aborted", onClose);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }

  return true;
}
