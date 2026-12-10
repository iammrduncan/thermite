import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ATTEMPT_ARTIFACT_SHA256_RE,
  type AttemptArtifactSummary,
  inferAttemptArtifactMime,
  isValidAttemptArtifactName,
  MAX_ATTEMPT_ARTIFACT_FILE_BYTES,
  MAX_ATTEMPT_ARTIFACT_FILES,
  MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES,
} from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";

export type StoreAttemptArtifactInput = Readonly<{
  runId: string;
  attemptId: string;
  jobId: string;
  name: string;
  expectedSha256: string;
  mime?: string;
  data: Uint8Array;
}>;

export type StoredAttemptArtifactRecord = Readonly<{
  runId: string;
  attemptId: string;
  jobId: string;
  name: string;
  sha256: string;
  bytes: number;
  mime: string;
  storagePath: string;
  createdAt: string;
}>;

export type ReadAttemptArtifactRecord = Readonly<{
  runId: string;
  attemptId: string;
  name: string;
  sha256: string;
  bytes: number;
  mime: string;
  createdAt: string;
  data: Buffer;
}>;

export type AttemptArtifactStoreOptions = Readonly<{
  sql: PluginSql;
  dataDir?: string;
}>;

export type AttemptArtifactStore = Readonly<{
  readonly rootDir: string;
  storeUpload(input: StoreAttemptArtifactInput): Promise<StoredAttemptArtifactRecord>;
  listForAttempt(runId: string, attemptId: string): Promise<readonly AttemptArtifactSummary[]>;
  readForAttempt(
    runId: string,
    attemptId: string,
    name: string,
  ): Promise<ReadAttemptArtifactRecord | null>;
}>;

const SAFE_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*charset=[a-z0-9._-]+)?$/i;

function sanitizeMime(raw: string | undefined, name: string): string {
  const cleaned = typeof raw === "string" ? raw.trim().slice(0, 128) : "";
  if (cleaned && SAFE_MIME_RE.test(cleaned)) return cleaned;
  return inferAttemptArtifactMime(name);
}

function toIsoTimestamp(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    return val;
  }
  return new Date(0).toISOString();
}

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function digestsEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function createAttemptArtifactStore(
  opts: AttemptArtifactStoreOptions,
): AttemptArtifactStore {
  const baseDataDir = opts.dataDir
    ? resolve(opts.dataDir)
    : join(tmpdir(), `thermite-attempt-artifacts-${process.pid}`);
  const rootDir = resolve(baseDataDir, "attempt-artifacts");
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;

  const resolveSafeStoragePath = (rawPath: string): string => {
    const candidate = resolve(rawPath);
    if (!candidate.startsWith(rootPrefix)) {
      throw new ThermiteError("FORBIDDEN", "Artifact storage path escapes artifact root.");
    }
    return candidate;
  };

  const writeBlobContentAddressed = async (sha: string, data: Uint8Array): Promise<string> => {
    const shard = sha.slice(0, 2);
    const target = resolveSafeStoragePath(join(rootDir, shard, sha));
    if (await fileExists(target)) return target;
    await mkdir(dirname(target), { recursive: true });
    const tmpPath = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmpPath, data, { mode: 0o644 });
      await rename(tmpPath, target);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (await fileExists(target)) return target;
      throw err;
    }
    return target;
  };

  return {
    rootDir,
    async storeUpload(input) {
      const { runId, attemptId, jobId, name, data } = input;
      if (!runId.trim() || !attemptId.trim() || !jobId.trim()) {
        throw new ThermiteError("VALIDATION_ERROR", "Missing runId, attemptId, or jobId.");
      }
      if (!isValidAttemptArtifactName(name)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid artifact filename "${name}". Expected flat name matching ^[A-Za-z0-9._-]{1,128}$.`,
        );
      }
      const expected = input.expectedSha256.trim().toLowerCase();
      if (!ATTEMPT_ARTIFACT_SHA256_RE.test(expected)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "X-Thermite-Sha256 header must be a 64-character lowercase hex SHA-256 digest.",
        );
      }
      if (data.byteLength > MAX_ATTEMPT_ARTIFACT_FILE_BYTES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Artifact "${name}" exceeds per-file cap (${data.byteLength} > ${MAX_ATTEMPT_ARTIFACT_FILE_BYTES} bytes).`,
        );
      }
      const actual = sha256Hex(data);
      if (!digestsEqual(actual, expected)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `SHA-256 digest mismatch for artifact "${name}" (expected ${expected}, got ${actual}).`,
        );
      }

      const [attemptStats] = await opts.sql<{ cnt: string | number; total_bytes: string | number }>`
        SELECT COUNT(*)::int AS cnt, COALESCE(SUM(bytes), 0)::bigint AS total_bytes
        FROM thermite_attempt_artifacts
        WHERE run_id = ${runId} AND attempt_id = ${attemptId} AND name <> ${name}
      `;
      const existingAttemptCount = Number(attemptStats?.cnt ?? 0);
      const existingAttemptBytes = Number(attemptStats?.total_bytes ?? 0);
      if (existingAttemptCount >= MAX_ATTEMPT_ARTIFACT_FILES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Attempt "${attemptId}" already reached max ${MAX_ATTEMPT_ARTIFACT_FILES} artifacts.`,
        );
      }
      if (existingAttemptBytes + data.byteLength > MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Attempt "${attemptId}" total artifact size exceeds ${MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES} bytes.`,
        );
      }

      const [jobStats] = await opts.sql<{ cnt: string | number }>`
        SELECT COUNT(*)::int AS cnt
        FROM thermite_attempt_artifacts
        WHERE job_id = ${jobId} AND name <> ${name}
      `;
      if (Number(jobStats?.cnt ?? 0) >= MAX_ATTEMPT_ARTIFACT_FILES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Job "${jobId}" already reached max ${MAX_ATTEMPT_ARTIFACT_FILES} artifacts.`,
        );
      }

      const mime = sanitizeMime(input.mime, name);
      const storagePath = await writeBlobContentAddressed(actual, data);

      const [row] = await opts.sql<{ created_at: unknown }>`
        INSERT INTO thermite_attempt_artifacts (
          run_id, attempt_id, job_id, name, sha256, bytes, mime, storage_path
        ) VALUES (
          ${runId}, ${attemptId}, ${jobId}, ${name}, ${actual}, ${data.byteLength}, ${mime}, ${storagePath}
        )
        ON CONFLICT (run_id, attempt_id, name) DO UPDATE SET
          job_id = EXCLUDED.job_id,
          sha256 = EXCLUDED.sha256,
          bytes = EXCLUDED.bytes,
          mime = EXCLUDED.mime,
          storage_path = EXCLUDED.storage_path,
          created_at = NOW()
        RETURNING created_at
      `;
      return {
        runId,
        attemptId,
        jobId,
        name,
        sha256: actual,
        bytes: data.byteLength,
        mime,
        storagePath,
        createdAt: toIsoTimestamp(row?.created_at),
      };
    },

    async listForAttempt(runId, attemptId) {
      const rows = await opts.sql<{
        name: string;
        sha256: string;
        bytes: number | string;
        mime: string;
        created_at: unknown;
      }>`
        SELECT name, sha256, bytes, mime, created_at
        FROM thermite_attempt_artifacts
        WHERE run_id = ${runId} AND attempt_id = ${attemptId}
        ORDER BY created_at ASC, name ASC
      `;
      return rows.map((r) => ({
        name: String(r.name),
        sha256: String(r.sha256),
        bytes: Math.max(0, Math.trunc(Number(r.bytes))),
        mime: String(r.mime),
        createdAt: toIsoTimestamp(r.created_at),
      }));
    },

    async readForAttempt(runId, attemptId, name) {
      if (!isValidAttemptArtifactName(name)) {
        throw new ThermiteError("VALIDATION_ERROR", `Invalid artifact filename "${name}".`);
      }
      const [row] = await opts.sql<{
        name: string;
        sha256: string;
        bytes: number | string;
        mime: string;
        storage_path: string;
        created_at: unknown;
      }>`
        SELECT name, sha256, bytes, mime, storage_path, created_at
        FROM thermite_attempt_artifacts
        WHERE run_id = ${runId} AND attempt_id = ${attemptId} AND name = ${name}
      `;
      if (!row) return null;
      const safePath = resolveSafeStoragePath(String(row.storage_path));
      let data: Buffer;
      try {
        data = await readFile(safePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
      return {
        runId,
        attemptId,
        name: String(row.name),
        sha256: String(row.sha256),
        bytes: Math.max(0, Math.trunc(Number(row.bytes))),
        mime: String(row.mime),
        createdAt: toIsoTimestamp(row.created_at),
        data,
      };
    },
  };
}
