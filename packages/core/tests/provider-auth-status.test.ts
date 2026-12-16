import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeJwtExpMs,
  deriveProviderAuthStatus,
  needsProactiveProviderRefresh,
  PROVIDER_EXPIRING_SOON_MS,
  PROVIDER_REFRESH_SKEW_MS,
  ProviderSummarySchema,
  parseProviderAuthMeta,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

function makeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

test("deriveProviderAuthStatus returns none when provider has no secret", () => {
  assert.equal(deriveProviderAuthStatus({ hasSecret: false }, NOW), "none");
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: false,
        recorded: { status: "reauth_required", checkedAt: "2026-12-16T11:00:00.000Z" },
      },
      NOW,
    ),
    "none",
  );
});

test("deriveProviderAuthStatus prioritizes recorded reauth_required over local expiry", () => {
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: true,
        expiresAtMs: NOW + 3_600_000,
        recorded: {
          status: "reauth_required",
          checkedAt: "2026-12-16T11:55:00.000Z",
          error: "HTTP 400: invalid_grant",
        },
      },
      NOW,
    ),
    "reauth_required",
  );
});

test("deriveProviderAuthStatus does NOT false-alarm expiring on short-lived refreshable OAuth tokens", () => {
  // 1-hour access token with working refreshToken stays valid (never noisy amber 'expiring')
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: true,
        expiresAtMs: NOW + 30 * 60_000,
      },
      NOW,
    ),
    "valid",
  );
});

test("deriveProviderAuthStatus marks expired access token as refreshable when canRefresh is true", () => {
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: true,
        expiresAtMs: NOW - 60_000,
      },
      NOW,
    ),
    "refreshable",
  );
});

test("deriveProviderAuthStatus marks non-refreshable expiring (<24h) and expired tokens honestly", () => {
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: false,
        expiresAtMs: NOW + PROVIDER_EXPIRING_SOON_MS + 60_000,
      },
      NOW,
    ),
    "valid",
  );
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: false,
        expiresAtMs: NOW + 6 * 3_600_000,
      },
      NOW,
    ),
    "expiring",
  );
  assert.equal(
    deriveProviderAuthStatus(
      {
        hasSecret: true,
        canRefresh: false,
        expiresAtMs: NOW - 1_000,
      },
      NOW,
    ),
    "expired",
  );
});

test("needsProactiveProviderRefresh respects 5m skew and canRefresh flag", () => {
  assert.equal(
    needsProactiveProviderRefresh({ canRefresh: true, expiresAtMs: NOW + 60_000 }, NOW),
    true,
  );
  assert.equal(
    needsProactiveProviderRefresh(
      { canRefresh: true, expiresAtMs: NOW + PROVIDER_REFRESH_SKEW_MS + 1_000 },
      NOW,
    ),
    false,
  );
  assert.equal(
    needsProactiveProviderRefresh({ canRefresh: false, expiresAtMs: NOW - 1_000 }, NOW),
    false,
  );
  assert.equal(needsProactiveProviderRefresh({ canRefresh: true }, NOW), false);
});

test("decodeJwtExpMs extracts JWT exp claim in ms and ignores non-JWT tokens", () => {
  const expSec = Math.floor(NOW / 1000) + 3600;
  assert.equal(decodeJwtExpMs(makeJwt({ exp: expSec, sub: "acct_1" })), expSec * 1000);
  assert.equal(decodeJwtExpMs("sk-not-a-jwt"), undefined);
  assert.equal(decodeJwtExpMs(undefined), undefined);
  assert.equal(decodeJwtExpMs(makeJwt({ sub: "no-exp" })), undefined);
});

test("parseProviderAuthMeta validates non-secret metadata safely", () => {
  assert.deepEqual(
    parseProviderAuthMeta({
      status: "reauth_required",
      checkedAt: "2026-12-16T12:00:00.000Z",
      error: "HTTP 401: Unauthorized",
    }),
    {
      status: "reauth_required",
      checkedAt: "2026-12-16T12:00:00.000Z",
      error: "HTTP 401: Unauthorized",
    },
  );
  assert.equal(parseProviderAuthMeta({ status: "bogus" }), null);
  assert.equal(parseProviderAuthMeta(null), null);
});

test("ProviderSummarySchema accepts additive auth-health fields and remains backward-compatible", () => {
  const minimal = ProviderSummarySchema.parse({
    id: "prv_1",
    kind: "anthropic",
    name: "Anthropic",
    authKind: "api_key",
    apiShape: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
    enabled: true,
    hasSecret: true,
    isDefault: true,
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  });
  assert.equal(minimal.authStatus, undefined);

  const enriched = ProviderSummarySchema.parse({
    ...minimal,
    authStatus: "reauth_required",
    tokenExpiresAt: "2026-12-16T11:00:00.000Z",
    canRefresh: false,
    authError: "HTTP 400: invalid_grant",
    authCheckedAt: "2026-12-16T12:00:00.000Z",
  });
  assert.equal(enriched.authStatus, "reauth_required");
  assert.equal(enriched.authError, "HTTP 400: invalid_grant");
  assert.equal(enriched.canRefresh, false);
});
