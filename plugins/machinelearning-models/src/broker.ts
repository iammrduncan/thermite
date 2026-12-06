import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import { DEFAULT_PREWARM_TIMEOUT_MS, PREP_TOKEN_GRACE_MS } from "@thermite/core/machine";
import type { PluginApi } from "@thermite/core/plugin";
import { z } from "zod";
import {
  COMMIT_SHA_RE,
  HF_API_BASE,
  HF_REPO_ID_RE,
  resolveHfModel,
  testHfToken,
} from "./hf-client.ts";
import {
  assertSafeRelPath,
  assertSafeRemoteUrl,
  createSafeFetch,
  type ResolveHost,
  redactSecrets,
  TRUSTED_HF_CDN_HOSTS,
} from "./ssrf.ts";
import type { MlModelStore, MlPluginSettings } from "./store.ts";

export const PREP_TOKEN_PREFIX = "thm_ml_";
export const PREP_TOKEN_V2_PREFIX = "thm_ml_v2.";
export const PREP_TOKEN_HMAC_SECRET_KEY = "prep_token_hmac_key";
export const DEFAULT_PREP_TOKEN_TTL_MS = DEFAULT_PREWARM_TIMEOUT_MS + PREP_TOKEN_GRACE_MS;
export const MAX_INLINE_FILE_BYTES = 32 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT = 120;
const REVOKED_JOB_TTL_MS = 24 * 60 * 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HF_SECRET_KEY = "hf_token";
const HF_TOKEN_META_KEY = "hf_token_meta";
const INTERNAL_CALLERS = new Set(["run_worker", "run_advisor"]);

export type PrepTokenScope = Readonly<{
  jobId: string;
  machineId: string;
  artifactSlugs: readonly string[];
  commitShas: readonly string[];
}>;

export type IssuedPrepToken = Readonly<{
  token: string;
  expiresAt: string;
}>;

type PrepTokenV2Payload = {
  v: 2;
  j: string;
  m: string;
  s: string[];
  c: string[];
  e: number;
  n: string;
};

type TrackedIssuedToken = {
  jobId: string;
  expiresAtMs: number;
};

type RateEntry = {
  windowStartMs: number;
  count: number;
  expiresAtMs: number;
};

function sha256Buf(raw: string): Buffer {
  return createHash("sha256").update(raw, "utf8").digest();
}

function normalizeHmacKey(raw?: Buffer | string): Buffer {
  if (Buffer.isBuffer(raw) && raw.byteLength >= 16) return Buffer.from(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[a-f0-9]{64,}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
    if (trimmed.length >= 16) return createHash("sha256").update(trimmed, "utf8").digest();
  }
  return randomBytes(32);
}

export type PrepTokenStoreOptions = Readonly<{
  now?: () => number;
  rateLimitPerMinute?: number;
  hmacKey?: Buffer | string;
  isJobFinished?: (jobId: string) => boolean;
}>;

export function createPrepTokenStore(opts?: PrepTokenStoreOptions) {
  const now = opts?.now ?? Date.now;
  const maxPerMin = opts?.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT;
  const hmacKey = normalizeHmacKey(opts?.hmacKey);
  const issuedTokens = new Map<string, TrackedIssuedToken>();
  const revokedTokens = new Map<string, number>();
  const revokedJobs = new Map<string, number>();
  const rateCounters = new Map<string, RateEntry>();

  function sweepExpired(nowMs: number): void {
    for (const [key, rec] of issuedTokens.entries()) {
      if (rec.expiresAtMs <= nowMs) issuedTokens.delete(key);
    }
    for (const [key, exp] of revokedTokens.entries()) {
      if (exp <= nowMs) revokedTokens.delete(key);
    }
    for (const [jobId, exp] of revokedJobs.entries()) {
      if (exp <= nowMs) revokedJobs.delete(jobId);
    }
    for (const [key, rec] of rateCounters.entries()) {
      if (rec.expiresAtMs <= nowMs) rateCounters.delete(key);
    }
  }

  function signPayload(payloadB64: string): Buffer {
    return createHmac("sha256", hmacKey).update(payloadB64, "utf8").digest();
  }

  function issue(scope: PrepTokenScope, ttlMs = DEFAULT_PREP_TOKEN_TTL_MS): IssuedPrepToken {
    const nowMs = now();
    sweepExpired(nowMs);
    const expiresAtMs = nowMs + Math.max(1_000, ttlMs);
    const payload: PrepTokenV2Payload = {
      v: 2,
      j: scope.jobId,
      m: scope.machineId,
      s: [...scope.artifactSlugs],
      c: scope.commitShas.map((s) => s.toLowerCase()),
      e: expiresAtMs,
      n: randomBytes(8).toString("hex"),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sigB64 = signPayload(payloadB64).toString("base64url");
    const token = `${PREP_TOKEN_V2_PREFIX}${payloadB64}.${sigB64}`;
    const hashKey = sha256Buf(token).toString("hex");
    issuedTokens.set(hashKey, { jobId: scope.jobId, expiresAtMs });
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  function parseV2(rawToken: string): PrepTokenV2Payload | null {
    if (!rawToken.startsWith(PREP_TOKEN_V2_PREFIX)) return null;
    const rest = rawToken.slice(PREP_TOKEN_V2_PREFIX.length);
    const dotIdx = rest.indexOf(".");
    if (dotIdx <= 0 || rest.indexOf(".", dotIdx + 1) !== -1) return null;
    const payloadB64 = rest.slice(0, dotIdx);
    const sigB64 = rest.slice(dotIdx + 1);
    if (!payloadB64 || !sigB64) return null;
    const expectedSig = signPayload(payloadB64);
    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(sigB64, "base64url");
    } catch {
      return null;
    }
    if (actualSig.length !== expectedSig.length || !timingSafeEqual(expectedSig, actualSig)) {
      return null;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const p = decoded as Partial<PrepTokenV2Payload>;
    if (
      p.v !== 2 ||
      typeof p.j !== "string" ||
      typeof p.m !== "string" ||
      !Array.isArray(p.s) ||
      !p.s.every((x) => typeof x === "string") ||
      !Array.isArray(p.c) ||
      !p.c.every((x) => typeof x === "string") ||
      typeof p.e !== "number" ||
      !Number.isFinite(p.e) ||
      typeof p.n !== "string"
    ) {
      return null;
    }
    return p as PrepTokenV2Payload;
  }

  function revoke(token: string): boolean {
    const nowMs = now();
    const hashKey = sha256Buf(token).toString("hex");
    if (revokedTokens.has(hashKey)) return false;
    const tracked = issuedTokens.get(hashKey);
    if (tracked) {
      issuedTokens.delete(hashKey);
      revokedTokens.set(hashKey, Math.max(tracked.expiresAtMs, nowMs + 60_000));
      return true;
    }
    const parsed = parseV2(token);
    if (!parsed || parsed.e <= nowMs) return false;
    if (revokedJobs.has(parsed.j)) return false;
    revokedTokens.set(hashKey, Math.max(parsed.e, nowMs + 60_000));
    return true;
  }

  function revokeByJob(jobId: string): number {
    const nowMs = now();
    revokedJobs.set(jobId, nowMs + REVOKED_JOB_TTL_MS);
    let count = 0;
    for (const [key, rec] of issuedTokens.entries()) {
      if (rec.jobId === jobId) {
        issuedTokens.delete(key);
        revokedTokens.set(key, Math.max(rec.expiresAtMs, nowMs + 60_000));
        count += 1;
      }
    }
    return count;
  }

  function verify(
    rawToken: string,
    reqScope: Readonly<{ jobId: string; machineId: string; slug: string; commitSha?: string }>,
  ): Readonly<{
    jobId: string;
    machineId: string;
    expiresAt: string;
    commitShas: ReadonlySet<string>;
  }> {
    const nowMs = now();
    sweepExpired(nowMs);
    if (
      !rawToken.startsWith(PREP_TOKEN_PREFIX) ||
      rawToken.length < PREP_TOKEN_PREFIX.length + 16
    ) {
      throw new ThermiteError("UNAUTHORIZED", "Invalid or malformed prepare token.");
    }
    const parsed = parseV2(rawToken);
    if (!parsed || parsed.e <= nowMs) {
      throw new ThermiteError("UNAUTHORIZED", "Prepare token is invalid, revoked, or expired.");
    }
    const hashKey = sha256Buf(rawToken).toString("hex");
    if (
      revokedTokens.has(hashKey) ||
      revokedJobs.has(parsed.j) ||
      opts?.isJobFinished?.(parsed.j)
    ) {
      throw new ThermiteError("UNAUTHORIZED", "Prepare token is invalid, revoked, or expired.");
    }
    if (parsed.j !== reqScope.jobId || parsed.m !== reqScope.machineId) {
      throw new ThermiteError("FORBIDDEN", "Prepare token is not scoped to this job or machine.");
    }
    const artifactSlugs = new Set(parsed.s);
    if (!artifactSlugs.has(reqScope.slug)) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Prepare token is not scoped to artifact "${reqScope.slug}".`,
      );
    }
    const commitShas = new Set(parsed.c.map((s) => s.toLowerCase()));
    if (
      reqScope.commitSha !== undefined &&
      commitShas.size > 0 &&
      !commitShas.has(reqScope.commitSha.trim().toLowerCase())
    ) {
      throw new ThermiteError(
        "FORBIDDEN",
        "Prepare token is not scoped to the requested commitSha.",
      );
    }

    let rate = rateCounters.get(hashKey);
    if (!rate || nowMs - rate.windowStartMs >= RATE_WINDOW_MS) {
      rate = { windowStartMs: nowMs, count: 0, expiresAtMs: parsed.e };
      rateCounters.set(hashKey, rate);
    }
    rate.count += 1;
    if (rate.count > maxPerMin) {
      throw new ThermiteError("RATE_LIMITED", "Prepare broker rate limit exceeded.");
    }

    return {
      jobId: parsed.j,
      machineId: parsed.m,
      expiresAt: new Date(parsed.e).toISOString(),
      commitShas,
    };
  }

  function clear(): void {
    issuedTokens.clear();
    revokedTokens.clear();
    revokedJobs.clear();
    rateCounters.clear();
  }

  return { issue, revoke, revokeByJob, verify, clear, size: () => issuedTokens.size };
}

export type PrepTokenStore = ReturnType<typeof createPrepTokenStore>;

const TOKEN_SET_SCHEMA = z.object({
  token: z
    .string()
    .trim()
    .min(4, "Token must be at least 4 characters.")
    .max(512, "Token exceeds maximum length.")
    .refine((v) => !/\s/.test(v), "Token must not contain whitespace."),
});

const TOKEN_TEST_SCHEMA = z
  .object({
    token: z.string().trim().min(1).max(512).optional(),
  })
  .optional();

const SETTINGS_PATCH_SCHEMA = z.object({
  showNavItem: z.boolean().optional(),
  defaultStorageTarget: z.enum(["container_volume", "runner_host"]).optional(),
  maxArtifactCacheGb: z.number().finite().min(1).max(100_000).optional(),
  minFreeDiskGb: z.number().finite().min(0).max(10_000).optional(),
  requireSha256: z.boolean().optional(),
  autoDiscoverHeartbeat: z.boolean().optional(),
  scanRoots: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
});

const BROKER_RESOLVE_SCHEMA = z.object({
  jobId: z.string().trim().min(1).max(128),
  machineId: z.string().trim().min(1).max(128),
  slug: z.string().trim().min(1).max(128),
  repoId: z.string().trim().regex(HF_REPO_ID_RE, "Invalid repoId."),
  commitSha: z
    .string()
    .trim()
    .regex(COMMIT_SHA_RE, "commitSha must be a 40-char lowercase hex SHA."),
  path: z.string().trim().min(1).max(512),
});

const BROKER_MANIFEST_SCHEMA = z.object({
  jobId: z.string().trim().min(1).max(128),
  machineId: z.string().trim().min(1).max(128),
  slug: z.string().trim().min(1).max(128),
  repoId: z.string().trim().regex(HF_REPO_ID_RE, "Invalid repoId."),
  revision: z.string().trim().min(1).max(128).optional(),
  files: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
});

const NO_STORE_HEADERS = Object.freeze({ "cache-control": "no-store" });

function assertNotInternalRouteCaller(headers: Readonly<Record<string, string>>): void {
  const raw =
    headers["x-thermite-internal-role"] ??
    headers["x-thermite-internal-caller"] ??
    headers["x-thermite-caller-kind"] ??
    headers["x-thermite-principal-kind"] ??
    "";
  const normalized = raw.trim().toLowerCase();
  if (INTERNAL_CALLERS.has(normalized)) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Internal run agents are denied access to plugin broker endpoints.",
    );
  }
}

function parseBearerToken(headers: Readonly<Record<string, string>>): string {
  const auth = headers.authorization ?? headers.Authorization ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (!match?.[1]) {
    throw new ThermiteError("UNAUTHORIZED", "Missing Bearer prepare token.");
  }
  return match[1];
}

export type BrokerRoutesOptions = Readonly<{
  store: MlModelStore;
  prepTokens: PrepTokenStore;
  defaultSettings: MlPluginSettings;
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  hfApiBase?: string;
  allowHttp?: boolean;
}>;

export function registerBrokerRoutes(t: PluginApi, opts: BrokerRoutesOptions): void {
  const apiBase = (opts.hfApiBase ?? HF_API_BASE).replace(/\/+$/, "");

  // 1. GET /v1/plugins/machinelearning-models/token — owner session only; never returns plaintext!
  t.route(
    "GET",
    "/token",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const token = await t.secrets.get(HF_SECRET_KEY);
      const meta = await opts.store.getSettingValue<{ updatedAt?: string }>(HF_TOKEN_META_KEY, {});
      const configured = Boolean(token && token.trim().length > 0);
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          configured,
          ...(configured ? { hint: "hf_••••••••" } : {}),
          ...(configured && meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
          scope: "fetch_only",
        },
      };
    },
    { auth: "owner" },
  );

  // 2. POST /v1/plugins/machinelearning-models/token — owner session only; seals via AES-256-GCM
  t.route(
    "POST",
    "/token",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const parsed = TOKEN_SET_SCHEMA.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid Hugging Face token payload.", {
          issues: parsed.error.issues,
        });
      }
      await t.secrets.set(HF_SECRET_KEY, parsed.data.token);
      const updatedAt = new Date().toISOString();
      await opts.store.setSettingValue(HF_TOKEN_META_KEY, { updatedAt });
      t.log("[machinelearning-models] Owner updated sealed Hugging Face fetch token.");
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          configured: true,
          hint: "hf_••••••••",
          updatedAt,
          scope: "fetch_only",
        },
      };
    },
    { auth: "owner" },
  );

  // 3. DELETE /v1/plugins/machinelearning-models/token — owner session only
  t.route(
    "DELETE",
    "/token",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      await t.secrets.set(HF_SECRET_KEY, null);
      await opts.store.setSettingValue(HF_TOKEN_META_KEY, {});
      t.log("[machinelearning-models] Owner removed sealed Hugging Face fetch token.");
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { configured: false, scope: "fetch_only" },
      };
    },
    { auth: "owner" },
  );

  // 4. POST /v1/plugins/machinelearning-models/token/test — owner session only
  t.route(
    "POST",
    "/token/test",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const parsed = TOKEN_TEST_SCHEMA.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid token test payload.");
      }
      const candidate = parsed.data?.token ?? (await t.secrets.get(HF_SECRET_KEY)) ?? "";
      const result = await testHfToken(candidate, {
        fetch: opts.fetch,
        resolveHost: opts.resolveHost,
        apiBase,
        allowHttp: opts.allowHttp,
      });
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: result,
      };
    },
    { auth: "owner" },
  );

  // 5. GET /v1/plugins/machinelearning-models/settings
  t.route(
    "GET",
    "/settings",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const settings = await opts.store.getSettings(opts.defaultSettings);
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { settings },
      };
    },
    { auth: "authenticated" },
  );

  // 6. PATCH /v1/plugins/machinelearning-models/settings
  t.route(
    "PATCH",
    "/settings",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const parsed = SETTINGS_PATCH_SCHEMA.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid settings patch.", {
          issues: parsed.error.issues,
        });
      }
      const settings = await opts.store.patchSettings(parsed.data, opts.defaultSettings);
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: { settings },
      };
    },
    { auth: { capability: "machinelearning-models:manage" } },
  );

  // 7. POST /v1/plugins/machinelearning-models/broker/resolve — runner-only gated download broker
  //    auth: "public" at Door + mandatory constant-time Bearer thm_ml_* verification + strict scope binding.
  //    Raw hf_* tokens NEVER leave Control!
  t.route(
    "POST",
    "/broker/resolve",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const bearer = parseBearerToken(req.headers);
      const parsed = BROKER_RESOLVE_SCHEMA.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid broker resolve request.", {
          issues: parsed.error.issues,
        });
      }
      const safePath = assertSafeRelPath(parsed.data.path);
      const verified = opts.prepTokens.verify(bearer, {
        jobId: parsed.data.jobId,
        machineId: parsed.data.machineId,
        slug: parsed.data.slug,
        commitSha: parsed.data.commitSha,
      });

      const hfToken = await t.secrets.get(HF_SECRET_KEY);
      const encodedPath = safePath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const resolveUrl = `${apiBase}/${parsed.data.repoId}/resolve/${parsed.data.commitSha}/${encodedPath}`;

      // Hop 0 only (redirect: "manual"): keep HF auth strictly on HF origin, inspect 302 Location.
      const baseFetch = opts.fetch ?? fetch;
      const safeFetchHop0 = createSafeFetch({
        baseFetch,
        resolveHost: opts.resolveHost,
        allowHttp: opts.allowHttp,
        maxRedirects: 0,
      });
      await assertSafeRemoteUrl(resolveUrl, {
        resolveHost: opts.resolveHost,
        allowHttp: opts.allowHttp,
      });

      const upstreamHeaders: Record<string, string> = {};
      if (hfToken?.trim()) upstreamHeaders.authorization = `Bearer ${hfToken.trim()}`;

      const upstreamRes = await baseFetch(resolveUrl, {
        method: "GET",
        headers: upstreamHeaders,
        redirect: "manual",
        signal: req.signal,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ThermiteError("INTERNAL", `Broker upstream fetch failed: ${redactSecrets(msg)}`);
      });

      // Suppress unused-var lint on safeFetchHop0 while keeping SSRF check helper clear:
      void safeFetchHop0;

      const location = upstreamRes.headers.get("location");
      if (REDIRECT_STATUSES.has(upstreamRes.status) && location) {
        void upstreamRes.body?.cancel().catch(() => undefined);
        const redirectTarget = new URL(location, resolveUrl);
        const checked = await assertSafeRemoteUrl(redirectTarget, {
          resolveHost: opts.resolveHost,
          allowHttp: opts.allowHttp,
          allowHosts: TRUSTED_HF_CDN_HOSTS,
        });
        t.log(
          redactSecrets(
            `[machinelearning-models] broker redirect job=${verified.jobId} machine=${verified.machineId} slug=${parsed.data.slug} path=${safePath} host=${checked.url.hostname}`,
          ),
        );
        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: {
            mode: "redirect",
            url: checked.url.toString(),
            expiresAt: verified.expiresAt,
          },
        };
      }

      if (upstreamRes.status === 401 || upstreamRes.status === 403) {
        void upstreamRes.body?.cancel().catch(() => undefined);
        throw new ThermiteError(
          "UNAUTHORIZED",
          "Upstream rejected access to gated model file. Check owner Hugging Face token in Setup > ML Models.",
        );
      }
      if (!upstreamRes.ok) {
        void upstreamRes.body?.cancel().catch(() => undefined);
        throw new ThermiteError(
          "INTERNAL",
          `Upstream returned HTTP ${upstreamRes.status} for model file.`,
        );
      }

      const contentLenRaw = upstreamRes.headers.get("content-length");
      const declaredLen = contentLenRaw ? Number.parseInt(contentLenRaw, 10) : 0;
      if (declaredLen > MAX_INLINE_FILE_BYTES) {
        void upstreamRes.body?.cancel().catch(() => undefined);
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Non-LFS inline file exceeds ${MAX_INLINE_FILE_BYTES} byte limit.`,
        );
      }

      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      if (buf.byteLength > MAX_INLINE_FILE_BYTES) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Non-LFS inline file exceeds ${MAX_INLINE_FILE_BYTES} byte limit.`,
        );
      }
      const sha256 = createHash("sha256").update(buf).digest("hex");
      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          mode: "inline",
          contentBase64: buf.toString("base64"),
          sizeBytes: buf.byteLength,
          sha256,
        },
      };
    },
    { auth: "public" },
  );

  // 8. POST /v1/plugins/machinelearning-models/broker/manifest — runner-only gated metadata broker
  //    Resolves HF repo manifest on Control using sealed hf_token (or pinned DB record) so raw
  //    hf_* tokens never leave Control even for gated/private HF repos!
  t.route(
    "POST",
    "/broker/manifest",
    async (req) => {
      assertNotInternalRouteCaller(req.headers);
      const bearer = parseBearerToken(req.headers);
      const parsed = BROKER_MANIFEST_SCHEMA.safeParse(req.body);
      if (!parsed.success) {
        throw new ThermiteError("VALIDATION_ERROR", "Invalid broker manifest request.", {
          issues: parsed.error.issues,
        });
      }
      const reqRev = parsed.data.revision?.trim();
      const revIsSha = Boolean(reqRev && COMMIT_SHA_RE.test(reqRev.toLowerCase()));
      const verified = opts.prepTokens.verify(bearer, {
        jobId: parsed.data.jobId,
        machineId: parsed.data.machineId,
        slug: parsed.data.slug,
        ...(revIsSha && reqRev ? { commitSha: reqRev.toLowerCase() } : {}),
      });

      const pinned = await opts.store.getModelBySlug(parsed.data.slug).catch(() => null);
      const requestedGlobs = parsed.data.files ?? [];
      const pinnedMatches =
        pinned &&
        pinned.model.sourceKind === "huggingface" &&
        pinned.model.repoId === parsed.data.repoId &&
        (!reqRev || pinned.model.revision === reqRev.toLowerCase()) &&
        (requestedGlobs.length === 0 ||
          JSON.stringify(requestedGlobs) === JSON.stringify(pinned.model.fileGlobs));

      if (pinnedMatches && pinned) {
        const pinnedSha = pinned.model.revision?.toLowerCase();
        if (pinnedSha && verified.commitShas.size > 0 && !verified.commitShas.has(pinnedSha)) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Prepare token is not scoped to the pinned model commitSha.",
          );
        }
        return {
          status: 200,
          headers: NO_STORE_HEADERS,
          body: {
            sourceKind: "huggingface",
            repoId: pinned.model.repoId,
            revision: pinned.model.revision,
            commitSha: pinned.model.revision,
            format: pinned.model.format,
            gated: pinned.model.gated,
            hasPickleWeights: pinned.model.hasPickleWeights,
            totalBytes: pinned.model.totalBytes,
            manifestDigest: pinned.model.manifestDigest,
            files: pinned.files.map((f) => ({
              path: f.path,
              sizeBytes: f.sizeBytes,
              sha256: f.sha256,
              isLfs: f.isLfs,
            })),
          },
        };
      }

      const hfToken = await t.secrets.get(HF_SECRET_KEY);
      const meta = await resolveHfModel(
        {
          repoId: parsed.data.repoId,
          revision: reqRev || "main",
          files: parsed.data.files,
          token: hfToken,
        },
        {
          fetch: opts.fetch,
          resolveHost: opts.resolveHost,
          apiBase,
          allowHttp: opts.allowHttp,
        },
      );
      if (
        meta.commitSha &&
        verified.commitShas.size > 0 &&
        !verified.commitShas.has(meta.commitSha.toLowerCase())
      ) {
        throw new ThermiteError(
          "FORBIDDEN",
          "Prepare token is not scoped to the resolved commitSha.",
        );
      }

      return {
        status: 200,
        headers: NO_STORE_HEADERS,
        body: {
          sourceKind: "huggingface",
          repoId: meta.repoId,
          revision: meta.revision,
          commitSha: meta.commitSha,
          format: meta.format,
          gated: meta.gated,
          hasPickleWeights: meta.hasPickleWeights,
          totalBytes: meta.totalBytes,
          manifestDigest: meta.manifestDigest,
          files: meta.files,
        },
      };
    },
    { auth: "public" },
  );
}
