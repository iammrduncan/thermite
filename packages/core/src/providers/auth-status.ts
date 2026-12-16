import { z } from "zod";

export const PROVIDER_AUTH_STATUSES = [
  "valid",
  "refreshable",
  "expiring",
  "expired",
  "reauth_required",
  "none",
] as const;

export const ProviderAuthStatusSchema = z.enum(PROVIDER_AUTH_STATUSES);
export type ProviderAuthStatus = z.infer<typeof ProviderAuthStatusSchema>;

export const ProviderAuthMetaSchema = z
  .object({
    status: z.enum(["ok", "reauth_required"]),
    checkedAt: z.string().min(1).max(64),
    error: z.string().max(240).optional(),
    refreshedAt: z.string().min(1).max(64).optional(),
  })
  .strict();

export type ProviderAuthMeta = z.infer<typeof ProviderAuthMetaSchema>;

/** Matches libfx ProviderAuth.tla proactive refresh skew (5 minutes). */
export const PROVIDER_REFRESH_SKEW_MS = 5 * 60 * 1000;

/** Warn threshold for non-refreshable expiring tokens (24 hours). */
export const PROVIDER_EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

export type DeriveProviderAuthStatusInput = Readonly<{
  hasSecret: boolean;
  expiresAtMs?: number;
  canRefresh?: boolean;
  recorded?: ProviderAuthMeta | null;
  expiringSoonMs?: number;
}>;

export function parseProviderAuthMeta(raw: unknown): ProviderAuthMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = ProviderAuthMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Pure base64url JWT `exp` extractor (Sans-I/O, no `node:buffer`, no signature verification).
 * Returns epoch milliseconds when the payload has a finite positive `exp` claim.
 */
export function decodeJwtExpMs(token?: string): number | undefined {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  const part = parts[1];
  if (!part) return undefined;
  try {
    const b64 = part
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(part.length / 4) * 4, "=");
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const exp = (parsed as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export function needsProactiveProviderRefresh(
  input: Readonly<{ expiresAtMs?: number; canRefresh: boolean; skewMs?: number }>,
  nowMs: number,
): boolean {
  if (!input.canRefresh) return false;
  if (input.expiresAtMs === undefined || !Number.isFinite(input.expiresAtMs)) return false;
  const skew = input.skewMs ?? PROVIDER_REFRESH_SKEW_MS;
  return input.expiresAtMs - skew <= nowMs;
}

export function deriveProviderAuthStatus(
  input: DeriveProviderAuthStatusInput,
  nowMs: number,
): ProviderAuthStatus {
  if (!input.hasSecret) return "none";
  if (input.recorded?.status === "reauth_required") return "reauth_required";
  const exp = input.expiresAtMs;
  if (exp !== undefined && Number.isFinite(exp)) {
    if (exp <= nowMs) {
      return input.canRefresh ? "refreshable" : "expired";
    }
    const warnWindow = input.expiringSoonMs ?? PROVIDER_EXPIRING_SOON_MS;
    if (!input.canRefresh && exp - nowMs <= warnWindow) {
      return "expiring";
    }
  }
  return "valid";
}
