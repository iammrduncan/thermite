import { type JobStepResult, sanitizeJobExcerpt } from "@thermite/core/machine";

export const MAX_STEP_ERROR_BYTES = 4 * 1024;
export const MAX_JOB_STEP_ERRORS_BYTES = 16 * 1024;
export const MAX_STEP_DETAIL_BYTES = 512;
const MAX_STEP_RESULTS = 64;

function trimUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "…";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let sliceEnd = mid;
    // Avoid splitting a UTF-16 surrogate pair
    if (sliceEnd > 0 && sliceEnd < text.length) {
      const code = text.charCodeAt(sliceEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) sliceEnd -= 1;
    }
    if (Buffer.byteLength(text.slice(0, sliceEnd), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const clipped = text.slice(0, end).trimEnd();
  return clipped ? `${clipped}${suffix}` : "";
}

/**
 * Scrubs ANSI escapes, control chars, and secrets while preserving newlines,
 * and strictly bounds UTF-8 byte length to `maxBytes`.
 */
export function sanitizeUtf8JobExcerpt(
  raw: string | undefined,
  maxBytes: number,
): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const scrubbed = sanitizeJobExcerpt(raw, Math.max(16, maxBytes));
  if (!scrubbed) return undefined;
  const bounded = trimUtf8ToBytes(scrubbed, maxBytes);
  return bounded || undefined;
}

/**
 * Scrubs and caps incoming `job.finished` `stepResults` using newline-preserving
 * `sanitizeJobExcerpt` (`<= 4 KiB` per step, `<= 16 KiB` total diagnostic error bytes per job).
 */
export function sanitizeJobStepResults(
  rawSteps: readonly JobStepResult[] | undefined,
): readonly JobStepResult[] | undefined {
  if (!rawSteps?.length) return undefined;
  const limited = rawSteps.slice(0, MAX_STEP_RESULTS);

  type Entry = {
    step: JobStepResult;
    error?: string;
    errorBytes: number;
    detail?: string;
  };
  const entries: Entry[] = limited.map((step) => {
    const error = sanitizeUtf8JobExcerpt(step.error, MAX_STEP_ERROR_BYTES);
    const detail = sanitizeUtf8JobExcerpt(step.detail, MAX_STEP_DETAIL_BYTES);
    return {
      step,
      ...(error !== undefined ? { error } : {}),
      errorBytes: error !== undefined ? Buffer.byteLength(error, "utf8") : 0,
      ...(detail !== undefined ? { detail } : {}),
    };
  });

  const withErr = entries
    .map((e, idx) => ({ idx, bytes: e.errorBytes }))
    .filter((x) => x.bytes > 0);
  const totalBytes = withErr.reduce((sum, x) => sum + x.bytes, 0);

  if (totalBytes > MAX_JOB_STEP_ERRORS_BYTES && withErr.length > 0) {
    // Fair water-filling so short step errors keep full detail while long ones share remaining budget.
    const sorted = [...withErr].sort((a, b) => a.bytes - b.bytes || a.idx - b.idx);
    const caps = new Map<number, number>();
    let remainingBudget = MAX_JOB_STEP_ERRORS_BYTES;
    let remainingCount = sorted.length;
    for (const item of sorted) {
      const share = Math.floor(remainingBudget / remainingCount);
      const alloc = Math.min(item.bytes, Math.min(MAX_STEP_ERROR_BYTES, share));
      caps.set(item.idx, alloc);
      remainingBudget = Math.max(0, remainingBudget - alloc);
      remainingCount -= 1;
    }
    for (const [idx, cap] of caps) {
      const entry = entries[idx];
      if (!entry?.error) continue;
      if (entry.errorBytes > cap) {
        const nextErr = trimUtf8ToBytes(entry.error, cap);
        entry.error = nextErr || undefined;
        entry.errorBytes = nextErr ? Buffer.byteLength(nextErr, "utf8") : 0;
      }
    }
  }

  return entries.map(({ step, error, detail }) => {
    const { error: _dropErr, detail: _dropDet, ...rest } = step;
    return {
      ...rest,
      ...(error !== undefined ? { error } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  });
}
