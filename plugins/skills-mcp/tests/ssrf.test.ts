import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import {
  assertSafeHttpsUrl,
  readResponseBytesBounded,
  readResponseTextBounded,
  redactSensitiveText,
  safeHttpsFetch,
} from "../src/ssrf.ts";

const ip4 = (...octets: number[]) => octets.join(".");
const PUBLIC_V4 = ip4(93, 184, 216, 34);
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

describe("skills-mcp SSRF guard", () => {
  test("allows public HTTPS URLs resolving to globally routable IPv4/IPv6", async () => {
    const r4 = await assertSafeHttpsUrl("https://mcp.example.com/v1", {
      resolveHost: async () => [PUBLIC_V4],
    });
    assert.equal(r4.url.hostname, "mcp.example.com");
    assert.deepEqual(r4.addresses, [PUBLIC_V4]);

    const r6 = await assertSafeHttpsUrl("https://mcp.example.com/v1", {
      resolveHost: async () => [PUBLIC_V6],
    });
    assert.deepEqual(r6.addresses, [PUBLIC_V6]);
  });

  test("blocks non-HTTPS schemes, credentials, control chars, loopback, metadata, and internal hosts", async () => {
    const blockedUrls = [
      "http://mcp.example.com/v1",
      "file:///etc/passwd",
      "ftp://mcp.example.com/file",
      "https://user:pass@mcp.example.com/v1",
      "https://mcp.example.com\\@evil.com/v1",
      "https://localhost/v1",
      "https://sub.localhost/v1",
      "https://printer.local/v1",
      "https://control.internal/v1",
      "https://router.home.arpa/v1",
      "https://postgres/v1",
      "https://metadata.google.internal/computeMetadata/v1",
      `https://${ip4(127, 0, 0, 1)}/v1`,
      `https://${ip4(10, 0, 0, 1)}/v1`,
      `https://${ip4(172, 16, 0, 1)}/v1`,
      `https://${ip4(192, 168, 1, 1)}/v1`,
      `https://${ip4(100, 64, 0, 1)}/v1`,
      `https://${ip4(169, 254, 169, 254)}/latest/meta-data`,
      "https://[::1]/v1",
      "https://[fc00::1]/v1",
      "https://[fd12:3456::1]/v1",
      `https://[::ffff:${ip4(127, 0, 0, 1)}]/v1`,
      `https://[::ffff:${ip4(10, 0, 0, 5)}]/v1`,
    ];

    for (const url of blockedUrls) {
      await assert.rejects(
        () => assertSafeHttpsUrl(url, { resolveHost: async () => [PUBLIC_V4] }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        `Expected FORBIDDEN for ${url}`,
      );
    }
  });

  test("fails closed when DNS resolves to private/loopback or empty addresses (including mixed results)", async () => {
    const privateIps = [
      ip4(127, 0, 0, 1),
      ip4(10, 1, 2, 3),
      ip4(172, 20, 0, 1),
      ip4(192, 168, 0, 5),
      ip4(100, 64, 10, 1),
      ip4(169, 254, 169, 254),
      "::1",
      "fc00::1",
      `::ffff:${ip4(10, 0, 0, 1)}`,
    ];

    for (const badIp of privateIps) {
      await assert.rejects(
        () =>
          assertSafeHttpsUrl("https://rebind.example.com/v1", {
            resolveHost: async () => [PUBLIC_V4, badIp],
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        `Expected mixed DNS result containing ${badIp} to fail closed`,
      );
    }

    await assert.rejects(
      () =>
        assertSafeHttpsUrl("https://empty.example.com/v1", {
          resolveHost: async () => [],
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  test("strips Authorization/Cookie/API-key headers across redirects and caps at 3 hops", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const hdrs = new Headers(init?.headers);
      seenHeaders.push(Object.fromEntries(hdrs.entries()));
      if (url.endsWith("/hop0")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example.com/hop1" },
        });
      }
      if (url.endsWith("/hop1")) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://cdn2.example.com/hop2" },
        });
      }
      if (url.endsWith("/hop2")) {
        return new Response(null, {
          status: 308,
          headers: { location: "https://final.example.com/hop3" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const res = await safeHttpsFetch(
      "https://start.example.com/hop0",
      {
        method: "GET",
        headers: {
          authorization: "Bearer topsecretvalue123",
          cookie: "session=abc",
          "x-api-key": "key123",
          "x-subscription-token": "brave123",
          accept: "application/json",
        },
      },
      { baseFetch: mockFetch, resolveHost: async () => [PUBLIC_V4], maxRedirects: 3 },
    );

    assert.equal(res.status, 200);
    assert.equal(seenUrls.length, 4);
    assert.equal(seenHeaders[0]?.authorization, "Bearer topsecretvalue123");
    for (let i = 1; i < seenHeaders.length; i += 1) {
      assert.equal(seenHeaders[i]?.authorization, undefined);
      assert.equal(seenHeaders[i]?.cookie, undefined);
      assert.equal(seenHeaders[i]?.["x-api-key"], undefined);
      assert.equal(seenHeaders[i]?.["x-subscription-token"], undefined);
      assert.equal(seenHeaders[i]?.accept, "application/json");
    }

    // 4th hop must be rejected even if maxRedirects > 3 is requested (clamped to 3).
    const infiniteRedirect: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://loop.example.com/next" },
      });
    await assert.rejects(
      () =>
        safeHttpsFetch("https://loop.example.com/start", undefined, {
          baseFetch: infiniteRedirect,
          resolveHost: async () => [PUBLIC_V4],
          maxRedirects: 10,
        }),
      (err) =>
        isThermiteError(err) &&
        err.code === "FORBIDDEN" &&
        /Too many HTTP redirects/.test(err.message),
    );
  });

  test("blocks redirect hops targeting private IPs or HTTP downgrades", async () => {
    let calls = 0;
    const toPrivateFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://${ip4(169, 254, 169, 254)}/latest/meta-data` },
      });
    };

    await assert.rejects(
      () =>
        safeHttpsFetch("https://safe.example.com/start", undefined, {
          baseFetch: toPrivateFetch,
          resolveHost: async () => [PUBLIC_V4],
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    assert.equal(calls, 1);

    const toHttpFetch: typeof fetch = async () =>
      new Response(null, {
        status: 301,
        headers: { location: "http://safe.example.com/downgrade" },
      });
    await assert.rejects(
      () =>
        safeHttpsFetch("https://safe.example.com/start", undefined, {
          baseFetch: toHttpFetch,
          resolveHost: async () => [PUBLIC_V4],
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  test("enforces bounded body reading and redacts Bearer/credentials", async () => {
    const bigRes = new Response("a".repeat(2048), { status: 200 });
    await assert.rejects(
      () => readResponseTextBounded(bigRes, 512, "Test payload"),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const binRes = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 });
    await assert.rejects(
      () => readResponseTextBounded(binRes, 512, "Binary payload"),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const okBytes = await readResponseBytesBounded(new Response("hello", { status: 200 }), 64);
    assert.equal(new TextDecoder().decode(okBytes), "hello");

    const redacted = redactSensitiveText(
      "Failed with Bearer secret_token_abc123 on https://alice:pw@example.com/mcp",
    );
    assert.ok(!redacted.includes("secret_token_abc123"));
    assert.ok(!redacted.includes("alice:pw"));
  });
});
