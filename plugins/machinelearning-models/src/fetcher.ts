import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import { SHA256_HEX_RE } from "./hf-client.ts";
import { createSafeFetch, type ResolveHost, redactSecrets } from "./ssrf.ts";

export type DownloadProgress = Readonly<{
  bytesDownloaded: number;
  totalBytes: number;
  bytesPerSec: number;
}>;

export type ResolvedDownloadSource =
  | Readonly<{ mode: "redirect"; url: string }>
  | Readonly<{ mode: "inline"; content: Uint8Array; sha256?: string }>;

export type DownloadFileOptions = Readonly<{
  url?: string;
  resolveSource?: () => Promise<ResolvedDownloadSource>;
  destPartPath: string;
  expectedSha256?: string;
  expectedSize?: number;
  requireSha256?: boolean;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  allowHttp?: boolean;
  allowHosts?: readonly string[];
  redirectAllowHosts?: readonly string[];
  onProgress?: (progress: DownloadProgress) => void;
}>;

export type DownloadFileResult = Readonly<{
  sha256: string;
  sizeBytes: number;
  resumed: boolean;
}>;

async function hashExistingFile(
  filePath: string,
): Promise<{ hash: ReturnType<typeof createHash>; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(filePath);
    rs.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    rs.on("end", resolve);
    rs.on("error", reject);
  });
  return { hash, bytes };
}

function parseContentRangeStart(header: string | null): number | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(header.trim());
  if (!m?.[1]) return null;
  const start = Number.parseInt(m[1], 10);
  return Number.isFinite(start) && start >= 0 ? start : null;
}

export async function downloadFileWithVerify(
  opts: DownloadFileOptions,
): Promise<DownloadFileResult> {
  const expectedSha = opts.expectedSha256?.trim().toLowerCase();
  if (expectedSha !== undefined && !SHA256_HEX_RE.test(expectedSha)) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid expected SHA-256 digest format.");
  }
  const requireSha = opts.requireSha256 ?? true;
  if (requireSha && !expectedSha) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "SHA-256 verification is required (requireSha256=true) but no expectedSha256 was provided.",
    );
  }

  await mkdir(dirname(opts.destPartPath), { recursive: true, mode: 0o700 });

  const safeFetch = createSafeFetch({
    baseFetch: opts.fetch,
    resolveHost: opts.resolveHost,
    allowHttp: opts.allowHttp,
    allowHosts: opts.allowHosts,
    redirectAllowHosts: opts.redirectAllowHosts,
  });

  let currentUrl = opts.url;
  const resolveUrlOrInline = async (): Promise<ResolvedDownloadSource> => {
    if (opts.resolveSource) return opts.resolveSource();
    if (!currentUrl) {
      throw new ThermiteError("VALIDATION_ERROR", "Download requires either url or resolveSource.");
    }
    return { mode: "redirect", url: currentUrl };
  };

  let existingBytes = 0;
  try {
    const st = await stat(opts.destPartPath);
    if (st.isFile() && st.size > 0) existingBytes = st.size;
  } catch {
    existingBytes = 0;
  }
  if (opts.expectedSize !== undefined && existingBytes > opts.expectedSize) {
    await rm(opts.destPartPath, { force: true });
    existingBytes = 0;
  }

  let source = await resolveUrlOrInline();
  if (source.mode === "inline") {
    const actualSha = createHash("sha256").update(source.content).digest("hex");
    if (opts.expectedSize !== undefined && source.content.byteLength !== opts.expectedSize) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Inline download size mismatch: expected ${opts.expectedSize} bytes, got ${source.content.byteLength}.`,
      );
    }
    if (expectedSha && actualSha !== expectedSha) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `SHA-256 mismatch on inline download: expected ${expectedSha}, got ${actualSha}.`,
      );
    }
    const fh = await open(opts.destPartPath, "w", 0o600);
    try {
      await fh.writeFile(source.content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    opts.onProgress?.({
      bytesDownloaded: source.content.byteLength,
      totalBytes: source.content.byteLength,
      bytesPerSec: source.content.byteLength,
    });
    return { sha256: actualSha, sizeBytes: source.content.byteLength, resumed: false };
  }

  currentUrl = source.url;

  const attemptFetch = async (urlToFetch: string, resumeFrom: number): Promise<Response> => {
    const hdrs: Record<string, string> = { ...(opts.headers ?? {}) };
    if (resumeFrom > 0) hdrs.range = `bytes=${resumeFrom}-`;
    return safeFetch(urlToFetch, {
      method: "GET",
      headers: hdrs,
      signal: opts.signal,
    });
  };

  let res: Response;
  try {
    res = await attemptFetch(currentUrl, existingBytes);
    // Transparently re-resolve pre-signed URL once if expired during resume.
    if ((res.status === 401 || res.status === 403) && opts.resolveSource) {
      void res.body?.cancel().catch(() => undefined);
      source = await opts.resolveSource();
      if (source.mode === "redirect") {
        currentUrl = source.url;
        res = await attemptFetch(currentUrl, existingBytes);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError("INTERNAL", `Download failed: ${redactSecrets(msg)}`);
  }

  if (!res.ok && res.status !== 206) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError(
      res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "INTERNAL",
      `Download HTTP ${res.status} for artifact.`,
    );
  }

  let resumed = false;
  let hash = createHash("sha256");
  let bytesDownloaded = 0;

  if (existingBytes > 0 && res.status === 206) {
    const rangeStart = parseContentRangeStart(res.headers.get("content-range"));
    if (rangeStart === existingBytes) {
      const hashed = await hashExistingFile(opts.destPartPath);
      hash = hashed.hash;
      bytesDownloaded = hashed.bytes;
      resumed = true;
    }
  }

  const contentLenRaw = res.headers.get("content-length");
  const contentLen = contentLenRaw ? Number.parseInt(contentLenRaw, 10) : 0;
  const totalBytes =
    opts.expectedSize ??
    (Number.isFinite(contentLen) && contentLen > 0
      ? resumed
        ? bytesDownloaded + contentLen
        : contentLen
      : 0);

  const fh = await open(opts.destPartPath, resumed ? "a" : "w", 0o600);
  const startedAt = Date.now();
  let streamCompleted = false;

  try {
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 0) {
        hash.update(buf);
        await fh.writeFile(buf);
        bytesDownloaded += buf.byteLength;
      }
      streamCompleted = true;
    } else {
      const reader = res.body.getReader();
      while (true) {
        if (opts.signal?.aborted) {
          throw new ThermiteError("INTERNAL", "Download aborted.");
        }
        const { done, value } = await reader.read();
        if (done) {
          streamCompleted = true;
          break;
        }
        if (value && value.byteLength > 0) {
          hash.update(value);
          await fh.write(value, 0, value.byteLength);
          bytesDownloaded += value.byteLength;
          const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
          opts.onProgress?.({
            bytesDownloaded,
            totalBytes,
            bytesPerSec: Math.round(bytesDownloaded / elapsedSec),
          });
        }
      }
    }
    await fh.sync();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ThermiteError("INTERNAL", `Download stream error: ${redactSecrets(msg)}`);
  } finally {
    await fh.close();
  }

  if (!streamCompleted) {
    throw new ThermiteError("INTERNAL", "Download stream terminated before EOF.");
  }

  if (opts.expectedSize !== undefined && bytesDownloaded !== opts.expectedSize) {
    await rm(opts.destPartPath, { force: true });
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Downloaded file size mismatch: expected ${opts.expectedSize} bytes, got ${bytesDownloaded} bytes.`,
    );
  }

  const actualSha = hash.digest("hex");
  if (expectedSha && actualSha !== expectedSha) {
    await rm(opts.destPartPath, { force: true });
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `SHA-256 checksum mismatch: expected ${expectedSha}, got ${actualSha}.`,
    );
  }

  opts.onProgress?.({
    bytesDownloaded,
    totalBytes: totalBytes || bytesDownloaded,
    bytesPerSec: Math.round(bytesDownloaded / Math.max(0.001, (Date.now() - startedAt) / 1000)),
  });

  return { sha256: actualSha, sizeBytes: bytesDownloaded, resumed };
}
