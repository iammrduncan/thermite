import { z } from "zod";
import { ThermiteError } from "../errors.ts";
import { EXPLORER_VIEW_ID_RE } from "./dashboards.ts";
import { LogLevelSchema, LogSourceSchema, LogStreamSchema, LogsFilterBase } from "./types.ts";

export const EXPORT_FORMATS = ["jsonl", "csv"] as const;
export const ExportFormatSchema = z.enum(EXPORT_FORMATS);
export type ExportFormat = z.output<typeof ExportFormatSchema>;

export const OSS_FREE_MAX_EXPORT_ROWS = 1_000;
export const MAX_EXPORT_ROWS = 50_000;
export const MAX_EXPORT_BYTES = 100 * 1024 * 1024; // 100 MiB (104,857,600 B)
export const EXPORT_BATCH_SIZE = 500;

/**
 * Formula-injection trigger regex applied strictly to CSV string cells:
 * catches leading tabs/CRs and optional leading ASCII spaces before `=`, `+`, `-`, or `@`.
 */
export const CSV_FORMULA_TRIGGER_RE = /^[\t\r]|^[ ]*[=+\-@]/;

export const EXPLORER_EXPORT_CSV_COLUMNS = [
  "id",
  "atMs",
  "seq",
  "source",
  "stream",
  "level",
  "runId",
  "campaignId",
  "attemptId",
  "jobId",
  "stepId",
  "machineId",
  "laneId",
  "modelId",
  "providerId",
  "requestId",
  "outcome",
  "durationMs",
  "message",
  "gitClonePath",
] as const;

export const EXPLORER_EXPORT_CSV_COLUMNS_WITH_PAYLOADS = [
  ...EXPLORER_EXPORT_CSV_COLUMNS,
  "requestBody",
  "responseBody",
] as const;

export const ExplorerExportRequestSchema = LogsFilterBase.extend({
  format: ExportFormatSchema.default("jsonl").describe("Output format (jsonl or csv)."),
  query: z.string().max(500).optional().describe("Explorer search query (alias for q)."),
  savedViewId: z
    .string()
    .regex(EXPLORER_VIEW_ID_RE)
    .optional()
    .describe("Optional saved Explorer view ID seeding filters."),
  source: LogSourceSchema.optional().describe("Single telemetry source filter."),
  stream: LogStreamSchema.optional().describe("Single output stream filter."),
  level: LogLevelSchema.optional().describe("Single severity level filter."),
  sinceMs: z.number().int().nonnegative().optional().describe("Start epoch ms (alias for fromMs)."),
  untilMs: z.number().int().nonnegative().optional().describe("End epoch ms (alias for toMs)."),
  order: z.enum(["desc", "asc"]).default("desc").describe("Row timestamp order (desc or asc)."),
  includePayloads: z
    .boolean()
    .default(false)
    .describe("Include scrubbed LLM request/response payloads when permitted."),
  maxRows: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXPORT_ROWS)
    .default(MAX_EXPORT_ROWS)
    .describe("Maximum rows to export (bounded by tier and 50,000 cap)."),
}).superRefine((req, ctx) => {
  const effectiveFrom = req.sinceMs ?? req.fromMs;
  const effectiveTo = req.untilMs ?? req.toMs;
  if (effectiveFrom !== undefined && effectiveTo !== undefined && effectiveFrom > effectiveTo) {
    ctx.addIssue({
      code: "custom",
      path: ["untilMs"],
      message: "End timestamp must be greater than or equal to start timestamp.",
    });
  }
});
export type ExplorerExportRequest = z.output<typeof ExplorerExportRequestSchema>;

export const ExplorerExportTruncationNoticeSchema = z.object({
  _thermiteExportNotice: z.literal("truncated"),
  reason: z.enum(["max_rows", "max_bytes"]),
  rowsWritten: z.number().int().nonnegative(),
  bytesWritten: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type ExplorerExportTruncationNotice = z.output<typeof ExplorerExportTruncationNoticeSchema>;

export type CsvCellValue = string | number | boolean | null | undefined;

const CSV_NEEDS_QUOTES_RE = /[,"\r\n]/;

/**
 * Neutralizes spreadsheet formula injection on string cells ONLY by prefixing `'`.
 */
export function neutralizeCsvFormula(value: string): string {
  return CSV_FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
}

/**
 * Pure RFC 4180 CSV cell formatter with spreadsheet formula neutralization applied strictly
 * to string cells (never mutating numbers, booleans, null, or undefined).
 */
export function formatCsvCell(value: CsvCellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  const safe = neutralizeCsvFormula(value);
  if (CSV_NEEDS_QUOTES_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a sequence of cell values as a single RFC 4180 CSV row terminated with CRLF.
 */
export function formatCsvRow(cells: readonly CsvCellValue[]): string {
  return `${cells.map(formatCsvCell).join(",")}\r\n`;
}

/**
 * Builds the deterministic Plane 1 Git Smart HTTP mirror path (`/git/runs/<encodedRunId>.git`).
 */
export function buildPlane1GitClonePath(runId: string): string {
  const trimmed = runId.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new ThermiteError("VALIDATION_ERROR", "runId must be a non-empty string.");
  }
  return `/git/runs/${encodeURIComponent(trimmed)}.git`;
}

/**
 * Builds a full Plane 1 Git Smart HTTP clone URL (`<baseUrl>/git/runs/<encodedRunId>.git`),
 * rejecting non-http(s) base URLs and safely percent-encoding `runId`.
 */
export function buildPlane1GitCloneUrl(baseUrl: string, runId: string): string {
  const rawBase = baseUrl.trim();
  if (!rawBase || rawBase.includes("\0")) {
    throw new ThermiteError("VALIDATION_ERROR", "baseUrl must be a non-empty http(s) URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid baseUrl "${rawBase}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ThermiteError("VALIDATION_ERROR", "baseUrl must use http:// or https://.");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}${buildPlane1GitClonePath(runId)}`;
}
