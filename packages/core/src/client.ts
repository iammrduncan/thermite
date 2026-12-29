import type { z } from "zod";
import type * as A from "./api/index.ts";
import { getCoreAction } from "./api/index.ts";
import * as E from "./errors.ts";

type Z = z.ZodType;
export type ThermiteClientOptions = {
  readonly baseUrl: string;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
};
export type CallOptions = {
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
};
export type PluginHttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type AttemptArtifactBinaryResult = Readonly<{
  bytes: Uint8Array;
  mime: string;
  sha256: string | null;
  etag: string | null;
}>;
export type ThermiteClient = {
  call<K extends A.CoreActionName>(
    name: K,
    input: A.InputOf<K>,
    opts?: CallOptions,
  ): Promise<A.OutputOf<K>>;
  callAction<N extends string, I extends Z, O extends Z>(
    def: A.ActionDef<N, I, O>,
    input: z.input<I>,
    opts?: CallOptions,
  ): Promise<z.output<O>>;
  callPlugin<T = unknown>(
    method: PluginHttpMethod,
    path: string,
    input?: Record<string, unknown>,
    opts?: CallOptions,
  ): Promise<T>;
  fetchAttemptArtifact?(
    input: A.InputOf<"attempts.artifact_get">,
    opts?: CallOptions,
  ): Promise<AttemptArtifactBinaryResult>;
};

const PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g;
const toRec = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const fail = (code: E.ThermiteErrorCode, msg: string, issues?: unknown): never => {
  throw new E.ThermiteError(code, msg, issues ? { issues } : undefined);
};

function buildQuery(rem: Record<string, unknown>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(rem)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (x !== undefined)
        qs.append(k, typeof x === "object" && x !== null ? JSON.stringify(x) : String(x));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

function mapHttpError(status: number, action: string, body: unknown): E.ThermiteError {
  const root = toRec(body);
  const err = typeof root.error === "object" && root.error !== null ? toRec(root.error) : root;
  const hit = Object.entries(E.ERROR_HTTP_STATUS).find(([, s]) => s === status)?.[0];
  const fallback: E.ThermiteErrorCode =
    status === 422 ? "VALIDATION_ERROR" : ((hit as E.ThermiteErrorCode | undefined) ?? "INTERNAL");
  const code = E.isThermiteErrorCode(err.code) ? err.code : fallback;
  const msg =
    typeof err.message === "string" && err.message ? err.message : `HTTP ${status} (${action}).`;
  return new E.ThermiteError(code, msg, err.details);
}

function composeCallSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const validTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.trunc(timeoutMs)
      : undefined;
  const timeoutSignal =
    validTimeout !== undefined && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(validTimeout)
      : undefined;
  if (callerSignal && timeoutSignal) {
    return typeof AbortSignal.any === "function"
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : callerSignal;
  }
  return callerSignal ?? timeoutSignal;
}

export function createThermiteClient(options: ThermiteClientOptions): ThermiteClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const defaultTimeoutMs = options.timeoutMs;

  async function invoke<T>(def: A.AnyActionDef, input: unknown, opts?: CallOptions): Promise<T> {
    const pIn = def.input.safeParse(input);
    if (!pIn.success) fail("VALIDATION_ERROR", `Invalid input: "${def.name}".`, pIn.error.issues);
    const fields = toRec(pIn.data);
    const used = new Set<string>();
    const path = def.http.path.replace(PARAM_RE, (_m, k: string) => {
      if (fields[k] === undefined || fields[k] === null)
        fail("VALIDATION_ERROR", `Missing param "${k}".`);
      used.add(k);
      return encodeURIComponent(String(fields[k]));
    });
    const rem = Object.fromEntries(
      Object.entries(fields).filter(([k, v]) => !used.has(k) && v !== undefined),
    );
    const isQuery = def.http.method === "GET" || def.http.method === "DELETE";
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(def.name === "attempts.artifact_get" ? { "x-thermite-artifact-format": "json" } : {}),
      ...options.headers,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...opts?.headers,
      ...(!isQuery ? { "content-type": "application/json" } : {}),
    };
    const signal = composeCallSignal(opts?.signal, opts?.timeoutMs ?? defaultTimeoutMs);
    const res = await fetchImpl(`${baseUrl}${path}${isQuery ? buildQuery(rem) : ""}`, {
      method: def.http.method,
      headers,
      ...(!isQuery ? { body: JSON.stringify(rem) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    let payload: unknown;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
    }
    if (!res.ok) throw mapHttpError(res.status, def.name, payload);
    const out = def.output.safeParse(payload);
    if (!out.success) fail("INTERNAL", `Invalid response: "${def.name}".`, out.error.issues);
    return out.data as T;
  }

  async function callPlugin<T = unknown>(
    method: PluginHttpMethod,
    path: string,
    input?: Record<string, unknown>,
    opts?: CallOptions,
  ): Promise<T> {
    let decoded = "";
    try {
      decoded = typeof path === "string" ? decodeURIComponent(path) : "";
    } catch {
      fail("VALIDATION_ERROR", `Invalid plugin path encoding: "${String(path)}".`);
    }
    const hasDotDot = (s: string) => s.includes("\\") || /(?:^|\/)\.\.(?:\/|$|\?|#)/.test(s);
    if (
      typeof path !== "string" ||
      !path.startsWith("/v1/plugins/") ||
      hasDotDot(path) ||
      hasDotDot(decoded)
    )
      fail("VALIDATION_ERROR", `Plugin path must start with "/v1/plugins/": "${String(path)}".`);
    const isQuery = method === "GET" || method === "DELETE";
    const rem = input
      ? Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))
      : {};
    const rawQs = isQuery ? buildQuery(rem) : "";
    const qs = rawQs ? (path.includes("?") ? `&${rawQs.slice(1)}` : rawQs) : "";
    const headers: Record<string, string> = {
      accept: "application/json",
      ...options.headers,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...opts?.headers,
      ...(!isQuery ? { "content-type": "application/json" } : {}),
    };
    const signal = composeCallSignal(opts?.signal, opts?.timeoutMs ?? defaultTimeoutMs);
    const res = await fetchImpl(`${baseUrl}${path}${qs}`, {
      method,
      headers,
      ...(!options.token ? { credentials: "same-origin" } : {}),
      ...(!isQuery ? { body: JSON.stringify(rem) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    let payload: unknown;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
    }
    if (!res.ok) throw mapHttpError(res.status, `${method} ${path}`, payload);
    return payload as T;
  }

  async function fetchAttemptArtifact(
    input: A.InputOf<"attempts.artifact_get">,
    opts?: CallOptions,
  ): Promise<AttemptArtifactBinaryResult> {
    const def = getCoreAction("attempts.artifact_get") as A.AnyActionDef;
    const pIn = def.input.safeParse(input);
    if (!pIn.success)
      fail("VALIDATION_ERROR", 'Invalid input: "attempts.artifact_get".', pIn.error.issues);
    const fields = pIn.data as { runId: string; attemptId: string; name: string };
    const path = `/v1/runs/${encodeURIComponent(fields.runId)}/attempts/${encodeURIComponent(fields.attemptId)}/artifacts/${encodeURIComponent(fields.name)}`;
    const headers: Record<string, string> = {
      ...options.headers,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...opts?.headers,
    };
    const signal = composeCallSignal(opts?.signal, opts?.timeoutMs ?? defaultTimeoutMs);
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: "GET",
      headers,
      ...(!options.token ? { credentials: "same-origin" } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let payload: unknown;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { message: text };
        }
      }
      throw mapHttpError(res.status, "attempts.artifact_get", payload);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    return {
      bytes: buf,
      mime: res.headers.get("content-type") ?? "application/octet-stream",
      sha256: res.headers.get("x-thermite-sha256"),
      etag: res.headers.get("etag"),
    };
  }

  return {
    call: (n, i, o) => invoke(getCoreAction(n) as A.AnyActionDef, i, o),
    callAction: (d, i, o) => invoke(d as A.AnyActionDef, i, o),
    callPlugin,
    fetchAttemptArtifact,
  };
}
