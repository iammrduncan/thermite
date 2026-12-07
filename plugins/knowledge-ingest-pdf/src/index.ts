import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { isThermiteErrorCode, ThermiteError } from "@thermite/core/errors";
import {
  type KbExtractLimits,
  type KbExtractMeta,
  type KbExtractor,
  type PluginApi,
  type PluginManifest,
  type PluginSetup,
  parsePluginManifest,
} from "@thermite/core/plugin";
import * as P from "./parsers.ts";
import { resolveSafeFilePath, type WorkerRequest } from "./worker.ts";

export {
  decodeXmlEntities,
  extractDocxToMarkdown,
  extractHtmlToMarkdown,
  extractPdfBuiltin,
  type IngestMime,
  type ParsedDocument,
  type ParseLimits,
  SUPPORTED_INGEST_MIMES,
  truncateChars,
} from "./parsers.ts";

type O1 = { allowedRoots?: readonly string[]; maxBytes?: number; maxPages?: number };
type O2 = { maxChars?: number; timeoutMs?: number; killGraceMs?: number };
export type IngestExtractorOptions = Readonly<
  O1 & O2 & { preferPdftotext?: boolean; workerPath?: string; signal?: AbortSignal }
>;

export const KNOWLEDGE_INGEST_PDF_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);
const UI_JS = readFileSync(new URL("../ui/client.mjs", import.meta.url), "utf8");
const UI_HDR = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const DEFAULT_WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));
const [POSIX, HARD_MAX_CHARS, MAX_STDERR] = [process.platform !== "win32", 5_000_000, 64 * 1024];
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const valErr = (m: string) => new ThermiteError("VALIDATION_ERROR", m);

function sigGrp(pid: number, sig: NodeJS.Signals | 0): boolean {
  for (const target of POSIX ? [-pid, pid] : [pid]) {
    try {
      process.kill(target, sig);
      return true;
    } catch (e) {
      const code = e instanceof Error && "code" in e ? e.code : undefined;
      if (code === "ESRCH" || (code === "EPERM" && target > 0)) return false;
      if (code !== "EPERM") throw e;
    }
  }
  return false;
}

const posInt = (raw: number | undefined, fb: number, name: string): number => {
  const n = raw ?? fb;
  if (!Number.isFinite(n) || n < 1) throw valErr(`Invalid ${name}: ${String(raw)}`);
  return Math.floor(n);
};

const settingInt = (raw: string | undefined, name: string): number | undefined =>
  raw?.trim() ? posInt(Number(raw.trim()), 0, `${name} setting`) : undefined;

function parseSettingRoots(raw: string | undefined): readonly string[] | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  if (s.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      throw valErr("Invalid allowedRoots setting: malformed JSON array");
    }
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string" && v.trim()))
      throw valErr("Invalid allowedRoots setting: expected array of non-empty strings");
    return parsed;
  }
  const list = s
    .split(delimiter)
    .map((v) => v.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

type RunOpts = Readonly<{
  timeoutMs: number;
  killGraceMs: number;
  maxChars: number;
  signal: AbortSignal;
}>;

function runWorkerProcess(
  workerPath: string,
  req: WorkerRequest,
  opts: RunOpts,
): Promise<P.ParsedDocument> {
  if (opts.signal.aborted)
    return Promise.reject(new ThermiteError("INTERNAL", "Document extraction aborted"));
  const maxOut = Math.min(Math.max(opts.maxChars * 6 + 65_536, 256 * 1024), 32 * 1024 * 1024);
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", workerPath],
      { detached: POSIX, stdio: ["pipe", "pipe", "pipe"] },
    );
    const [outParts, errParts]: [Buffer[], Buffer[]] = [[], []];
    let [outBytes, errBytes, done, until] = [0, 0, false, 0];
    let reason: "timeout" | "abort" | "overflow" | null = null;
    let [tmr, gTmr]: (ReturnType<typeof setTimeout> | undefined)[] = [undefined, undefined];

    const stop = (why: "timeout" | "abort" | "overflow") => {
      if (reason) return;
      [reason, until] = [why, Date.now() + opts.killGraceMs];
      if (child.pid && sigGrp(child.pid, "SIGTERM"))
        gTmr = setTimeout(() => child.pid && sigGrp(child.pid, "SIGKILL"), opts.killGraceMs);
    };
    const onAbort = () => stop("abort");
    opts.signal.addEventListener("abort", onAbort, { once: true });
    tmr = setTimeout(() => stop("timeout"), opts.timeoutMs);
    const claim = () => {
      if (done) return false;
      done = true;
      clearTimeout(tmr);
      opts.signal.removeEventListener("abort", onAbort);
      return true;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.byteLength;
      if (outBytes > maxOut) return stop("overflow");
      outParts.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_STDERR) return;
      const sl = chunk.subarray(0, MAX_STDERR - errBytes);
      errBytes += sl.byteLength;
      errParts.push(sl);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(req));
    child.on("error", (err) => {
      if (claim()) {
        clearTimeout(gTmr);
        reject(new ThermiteError("INTERNAL", `Extractor worker failed: ${err.message}`));
      }
    });
    child.on("close", (code) => {
      if (!claim()) return;
      void (async () => {
        if (reason && child.pid && POSIX) {
          while (Date.now() < until && sigGrp(child.pid, 0)) await wait(15);
          if (sigGrp(child.pid, 0)) sigGrp(child.pid, "SIGKILL");
          for (const end = Date.now() + 250; Date.now() < end && sigGrp(child.pid, 0); )
            await wait(10);
        }
        clearTimeout(gTmr);
        if (reason === "timeout")
          throw new ThermiteError(
            "INTERNAL",
            `Document extraction timed out after ${opts.timeoutMs}ms`,
          );
        if (reason === "abort") throw new ThermiteError("INTERNAL", "Document extraction aborted");
        if (reason === "overflow") throw valErr("Extractor worker output exceeded limit");
        const stderr = Buffer.concat(errParts, errBytes).toString("utf8").trim();
        if (code !== 0) {
          let errObj: { code?: unknown; message?: unknown } | null = null;
          try {
            errObj = JSON.parse(stderr) as { code?: unknown; message?: unknown };
          } catch {
            // Non-JSON stderr falls through to generic INTERNAL error.
          }
          if (errObj && isThermiteErrorCode(errObj.code) && typeof errObj.message === "string")
            throw new ThermiteError(errObj.code, errObj.message);
          throw new ThermiteError(
            "INTERNAL",
            stderr || `Extractor worker exited with code ${code}`,
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(outParts, outBytes).toString("utf8"));
        } catch {
          throw new ThermiteError("INTERNAL", "Extractor worker returned malformed JSON");
        }
        if (
          !parsed ||
          typeof parsed !== "object" ||
          typeof (parsed as P.ParsedDocument).text !== "string"
        )
          throw new ThermiteError("INTERNAL", "Extractor worker returned invalid payload");
        const res = parsed as P.ParsedDocument;
        return {
          text: P.truncateChars(res.text, opts.maxChars),
          ...(typeof res.pages === "number" ? { pages: res.pages } : {}),
          ...(typeof res.note === "string" ? { note: res.note } : {}),
        };
      })().then(resolve, reject);
    });
  });
}

export function createIngestExtractor(opts?: IngestExtractorOptions): KbExtractor {
  const defBytes = posInt(opts?.maxBytes, P.DEFAULT_MAX_BYTES, "maxBytes");
  const defPages = posInt(opts?.maxPages, P.DEFAULT_MAX_PAGES, "maxPages");
  const defChars = posInt(opts?.maxChars, P.DEFAULT_MAX_CHARS, "maxChars");
  const defTimeout = posInt(opts?.timeoutMs, P.DEFAULT_TIMEOUT_MS, "timeoutMs");
  const killGraceMs = posInt(opts?.killGraceMs, 250, "killGraceMs");
  const workerPath = opts?.workerPath ?? DEFAULT_WORKER;
  const preferPdftotext = opts?.preferPdftotext ?? true;

  return {
    mimeTypes: P.SUPPORTED_INGEST_MIMES,
    async extract(
      filePath: string,
      limits: KbExtractLimits,
      sig: AbortSignal,
      meta?: KbExtractMeta,
    ) {
      const maxBytes = Math.min(posInt(limits.maxBytes, defBytes, "maxBytes"), defBytes);
      const maxPages = Math.min(posInt(limits.maxPages, defPages, "maxPages"), defPages);
      const maxChars = Math.min(
        posInt(limits.maxChars, defChars, "maxChars"),
        opts?.maxChars !== undefined ? defChars : HARD_MAX_CHARS,
      );
      const timeoutMs = Math.min(posInt(limits.timeoutMs, defTimeout, "timeoutMs"), defTimeout);
      const signal = opts?.signal ? AbortSignal.any([sig, opts.signal]) : sig;
      if (signal.aborted) throw new ThermiteError("INTERNAL", "Document extraction aborted");
      const { realPath } = resolveSafeFilePath(filePath, maxBytes, opts?.allowedRoots);
      const rawMetaMime = meta?.mime?.split(";", 1)[0]?.trim().toLowerCase();
      const mime =
        (rawMetaMime && rawMetaMime !== "application/octet-stream"
          ? P.normalizeMime(rawMetaMime)
          : undefined) ??
        (meta?.filename ? P.inferMimeFromPath(meta.filename) : undefined) ??
        P.inferMimeFromPath(filePath);
      const req: WorkerRequest = {
        path: realPath,
        ...(mime ? { mime } : {}),
        limits: { maxChars, maxBytes, maxPages, timeoutMs },
        preferPdftotext,
        ...(opts?.allowedRoots !== undefined ? { allowedRoots: opts.allowedRoots } : {}),
      };
      return runWorkerProcess(workerPath, req, { timeoutMs, killGraceMs, maxChars, signal });
    },
  };
}

export function createKnowledgeIngestPdfPlugin(opts?: IngestExtractorOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const pref = t.settings.preferPdftotext?.trim().toLowerCase();
    if (pref && pref !== "true" && pref !== "false")
      throw valErr(`Invalid preferPdftotext setting: ${t.settings.preferPdftotext}`);
    const base = createIngestExtractor({
      ...opts,
      allowedRoots: opts?.allowedRoots ?? parseSettingRoots(t.settings.allowedRoots),
      maxBytes: opts?.maxBytes ?? settingInt(t.settings.maxBytes, "maxBytes"),
      maxPages: opts?.maxPages ?? settingInt(t.settings.maxPages, "maxPages"),
      maxChars: opts?.maxChars ?? settingInt(t.settings.maxChars, "maxChars"),
      timeoutMs: opts?.timeoutMs ?? settingInt(t.settings.timeoutMs, "timeoutMs"),
      preferPdftotext: opts?.preferPdftotext ?? (pref ? pref === "true" : undefined),
      signal: opts?.signal ? AbortSignal.any([opts.signal, t.signal]) : t.signal,
    });
    const active = new Set<Promise<void>>();
    const extractor: KbExtractor = {
      mimeTypes: base.mimeTypes,
      extract(filePath, limits, sig, meta) {
        const run = base.extract(filePath, limits, sig, meta);
        const settled = run.then(
          () => {
            active.delete(settled);
          },
          () => {
            active.delete(settled);
          },
        );
        active.add(settled);
        return run;
      },
    };
    t.route("GET", "/ui.js", () => ({ status: 200, headers: UI_HDR, body: UI_JS }), {
      auth: "public",
    });
    t.kb.registerExtractor(extractor);
    t.provide({ extractor });
    return async () => {
      await Promise.allSettled([...active]);
    };
  };
  return { manifest: KNOWLEDGE_INGEST_PDF_MANIFEST, setup };
}
