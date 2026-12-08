import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isBlockedHostName,
  isIpLiteral,
  isLoopbackHost,
  isPublicIp,
  isValidSafeHttpsUrl,
  MAX_SAFE_URL_LENGTH,
  normalizeHostname,
  parseIpv4,
  parseIpv6,
} from "../src/index.ts";
import * as netSubpath from "../src/net/index.ts";

const ip4 = (...o: number[]) => o.join(".");

const PUB_CF = ip4(1, 1, 1, 1);
const PUB_GOOG = ip4(8, 8, 8, 8);
const PUB_EXAMPLE = ip4(93, 184, 216, 34);

const PRIV_10_START = ip4(10, 0, 0, 1);
const PRIV_10_END = ip4(10, 255, 255, 254);
const PRIV_172_START = ip4(172, 16, 0, 1);
const PRIV_172_END = ip4(172, 31, 255, 254);
const PRIV_192_START = ip4(192, 168, 0, 1);
const PRIV_192_END = ip4(192, 168, 255, 254);
const CGNAT_START = ip4(100, 64, 0, 1);
const CGNAT_ALI = ip4(100, 100, 100, 200);
const CGNAT_END = ip4(100, 127, 255, 254);
const LOOP_ALT = ip4(127, 255, 255, 254);
const LINK_LOCAL = ip4(169, 254, 12, 34);
const IMDS = ip4(169, 254, 169, 254);
const IETF_PROTO = ip4(192, 0, 0, 1);
const RELAY_6TO4 = ip4(192, 88, 99, 1);
const BENCH_START = ip4(198, 18, 0, 1);
const BENCH_END = ip4(198, 19, 255, 254);
const MCAST_START = ip4(224, 0, 0, 1);
const MCAST_END = ip4(239, 255, 255, 255);
const RESERVED = ip4(240, 0, 0, 1);
const BROADCAST = ip4(255, 255, 255, 255);

describe("Pure Sans-I/O SSRF helpers (@thermite/core/net)", () => {
  it("exports identical symbols from root @thermite/core and @thermite/core/net subpath", () => {
    assert.equal(netSubpath.isPublicIp, isPublicIp);
    assert.equal(netSubpath.isValidSafeHttpsUrl, isValidSafeHttpsUrl);
    assert.equal(netSubpath.parseIpv4, parseIpv4);
    assert.equal(netSubpath.parseIpv6, parseIpv6);
    assert.equal(netSubpath.isIpLiteral, isIpLiteral);
    assert.equal(netSubpath.isLoopbackHost, isLoopbackHost);
    assert.equal(netSubpath.isBlockedHostName, isBlockedHostName);
    assert.equal(netSubpath.normalizeHostname, normalizeHostname);
    assert.equal(netSubpath.MAX_SAFE_URL_LENGTH, MAX_SAFE_URL_LENGTH);
  });

  it("parses IPv4 strictly and rejects octal, short, hex, integer, and out-of-range forms", () => {
    assert.deepEqual(parseIpv4("0.0.0.0"), [0, 0, 0, 0]);
    assert.deepEqual(parseIpv4("127.0.0.1"), [127, 0, 0, 1]);
    assert.deepEqual(parseIpv4(PUB_EXAMPLE), [93, 184, 216, 34]);

    for (const bad of [
      "",
      " ",
      "0177.0.0.1",
      "010.0.0.1",
      "127.0.0.01",
      "127.1",
      "127.0.1",
      "2130706433",
      "0x7f000001",
      "256.0.0.1",
      "1.2.3.4.5",
      "127.0.0.1.",
      " 127.0.0.1",
      "127.0.0.1 ",
      "a.b.c.d",
    ]) {
      assert.equal(parseIpv4(bad), null, `Expected parseIpv4(${JSON.stringify(bad)}) === null`);
    }
  });

  it("parses IPv6 strictly including embedded IPv4 tails and rejects malformed/zoned forms", () => {
    assert.deepEqual(parseIpv6("::"), [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(parseIpv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIpv6("[::1]"), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(parseIpv6("::ffff:127.0.0.1"), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    assert.deepEqual(
      parseIpv6("0:0:0:0:0:ffff:127.0.0.1"),
      [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001],
    );
    assert.deepEqual(
      parseIpv6("2606:4700:4700::1111"),
      [0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111],
    );

    for (const bad of [
      "",
      ":",
      ":::",
      ":::1",
      "1::2::3",
      ":1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7::8",
      "1:2:3:4:5:6::127.0.0.1",
      "127.0.0.1::",
      "::ffff:0177.0.0.1",
      "gggg::1",
      "12345::1",
      "[::1",
      "::1]",
      "fe80::1%eth0",
      "2606:4700:4700::1111%eth0",
    ]) {
      assert.equal(parseIpv6(bad), null, `Expected parseIpv6(${JSON.stringify(bad)}) === null`);
    }

    assert.equal(isIpLiteral("127.0.0.1"), true);
    assert.equal(isIpLiteral("::1"), true);
    assert.equal(isIpLiteral("fe80::1%eth0"), true);
    assert.equal(isIpLiteral("fe80::1%"), false);
    assert.equal(isIpLiteral("example.com"), false);
  });

  it("isPublicIp allows globally routable IPv4/IPv6 and blocks all special-purpose & private ranges", () => {
    const publicIps = [
      PUB_CF,
      PUB_GOOG,
      PUB_EXAMPLE,
      ip4(100, 63, 255, 255),
      ip4(100, 128, 0, 0),
      ip4(172, 15, 255, 255),
      ip4(172, 32, 0, 0),
      ip4(192, 167, 255, 255),
      ip4(192, 169, 0, 0),
      ip4(198, 17, 255, 255),
      ip4(198, 20, 0, 0),
      ip4(223, 255, 255, 255),
      `::ffff:${PUB_CF}`,
      `::ffff:${PUB_EXAMPLE}`,
      "2606:4700:4700::1111",
      "[2606:4700:4700::1111]",
      "2001:4860:4860::8888",
      "2a00:1450:4001:81f::200e",
      "2001:0200::1",
    ];
    for (const ip of publicIps) {
      assert.equal(isPublicIp(ip), true, `Expected public IP: ${ip}`);
    }

    const blockedIps = [
      // Unspecified & loopback IPv4
      "0.0.0.0",
      ip4(0, 255, 255, 255),
      "127.0.0.1",
      LOOP_ALT,
      // RFC 1918 private
      PRIV_10_START,
      PRIV_10_END,
      PRIV_172_START,
      PRIV_172_END,
      PRIV_192_START,
      PRIV_192_END,
      // RFC 6598 CGNAT / Tailscale / Alibaba IMDS
      CGNAT_START,
      CGNAT_ALI,
      CGNAT_END,
      // Link-local & AWS/GCP/Azure IMDS
      LINK_LOCAL,
      IMDS,
      // IETF protocol, 6to4 relay, benchmarking, RFC 5737 documentation
      IETF_PROTO,
      RELAY_6TO4,
      BENCH_START,
      BENCH_END,
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      // Multicast & reserved/broadcast
      MCAST_START,
      MCAST_END,
      RESERVED,
      BROADCAST,
      // IPv6 unspecified, loopback, IPv4-compatible, IPv4-translated
      "::",
      "::1",
      "[::1]",
      "::127.0.0.1",
      `::${PUB_CF}`,
      `::ffff:0:${PUB_CF}`,
      `::ffff:0:${IMDS}`,
      // IPv4-mapped IPv6 private/loopback/metadata/doc
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      `::ffff:${PRIV_10_START}`,
      `::ffff:${PRIV_172_START}`,
      `::ffff:${PRIV_192_START}`,
      `::ffff:${CGNAT_START}`,
      `::ffff:${IMDS}`,
      "::ffff:0.0.0.0",
      "::ffff:192.0.2.1",
      "[::ffff:7f00:1]",
      // NAT64, discard, Teredo, benchmark, ORCHID, documentation, 6to4
      "64:ff9b::127.0.0.1",
      `64:ff9b::${IMDS}`,
      `64:ff9b::${PUB_CF}`,
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "2001:db8::1",
      "3fff::1",
      "2002:7f00:0001::1",
      "2002:a9fe:a9fe::1",
      "2002:0101:0101::1",
      // ULA, link-local, site-local, multicast, zoned
      "fc00::1",
      "fd00::1",
      "fd00:ec2::254",
      "fdff:ffff:ffff:ffff::1",
      "fe80::1",
      "febf::1",
      "fe80::1%eth0",
      "2606:4700:4700::1111%eth0",
      "fec0::1",
      "ff00::1",
      "ff02::1",
      "ffff::1",
      // Malformed / obfuscated
      "",
      "localhost",
      "0177.0.0.1",
      "2130706433",
      "0x7f000001",
      "127.1",
    ];
    for (const ip of blockedIps) {
      assert.equal(isPublicIp(ip), false, `Expected blocked/non-public IP: ${ip}`);
    }
    assert.equal(isPublicIp(null as unknown as string), false);
    assert.equal(isPublicIp(undefined as unknown as string), false);
  });

  it("classifies loopback hosts across hostnames, IPv4, IPv6, and embedded forms", () => {
    for (const h of [
      "localhost",
      "LOCALHOST.",
      "api.localhost",
      "127.0.0.1",
      LOOP_ALT,
      "::1",
      "[::1]",
      "::1%lo0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::127.0.0.1",
      "::ffff:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "2002:7f00:0001::1",
    ]) {
      assert.equal(isLoopbackHost(h), true, `Expected loopback host: ${h}`);
    }
    for (const h of [PUB_CF, "usethermite.com", "2606:4700:4700::1111", PRIV_10_START, ""]) {
      assert.equal(isLoopbackHost(h), false, `Expected non-loopback host: ${h}`);
    }
  });

  it("isValidSafeHttpsUrl enforces strict HTTPS, no credentials, no internal hosts, and public IPs", () => {
    const allowedUrls = [
      "https://usethermite.com/examples/registry.json",
      "https://api.github.com:443/repos/org/repo?page=1#top",
      "HTTPS://EXAMPLE.COM/v1/feed.json",
      `https://${PUB_CF}/dns-query`,
      `https://${PUB_EXAMPLE}:8443/data.yaml`,
      "https://[2606:4700:4700::1111]/feed.json",
      `https://[::ffff:${PUB_CF}]/feed.json`,
    ];
    for (const url of allowedUrls) {
      assert.equal(isValidSafeHttpsUrl(url), true, `Expected safe HTTPS URL: ${url}`);
    }

    const blockedUrls = [
      // Schemes
      "",
      "   ",
      "http://usethermite.com/examples/registry.json",
      "HTTP://EXAMPLE.COM/feed.json",
      "file:///etc/passwd",
      "ftp://usethermite.com/file.tgz",
      "gopher://example.com:70/1",
      "data:text/plain,hello",
      "javascript:alert(1)",
      "wss://usethermite.com/ws",
      // Credentials & authority tricks
      "https://user:pass@usethermite.com/feed.json",
      "https://user@usethermite.com/feed.json",
      "https://:pass@usethermite.com/feed.json",
      "https://@usethermite.com/feed.json",
      "https://usethermite.com\\@evil.example/feed.json",
      // Whitespace, control chars, length
      " https://usethermite.com/",
      "https://usethermite.com/ ",
      "https://usethermite.com/a b",
      "https://usethermite.com/\n",
      "https://usethermite.com/\r",
      "https://usethermite.com/\x00",
      "https://usethermite.com/\x7f",
      `https://usethermite.com/${"a".repeat(MAX_SAFE_URL_LENGTH)}`,
      // Missing / internal / local / metadata / single-label hosts
      "https://",
      "https:///path",
      "https://localhost/api",
      "https://sub.localhost/api",
      "https://localhost./api",
      "https://printer.local/api",
      "https://printer.local./api",
      "https://service.internal/api",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://instance-data.ec2.internal/latest/",
      "https://metadata.goog/computeMetadata/v1/",
      "https://metadata/latest/",
      "https://instance-data/latest/",
      "https://postgres/query",
      "https://localhost.localdomain/",
      "https://router.home.arpa/",
      "https://bad..example.com/",
      // Private, loopback, CGNAT, IMDS, documentation, multicast IPv4/IPv6 literals
      "https://0.0.0.0/",
      "https://127.0.0.1/",
      "https://127.0.0.1./",
      `https://${PUB_CF}./`,
      `https://${LOOP_ALT}/`,
      `https://${PRIV_10_START}/`,
      `https://${PRIV_172_START}/`,
      `https://${PRIV_192_START}/`,
      `https://${CGNAT_START}/`,
      `https://${CGNAT_ALI}/`,
      `https://${IMDS}/latest/meta-data/`,
      `https://${BENCH_START}/`,
      "https://192.0.2.1/",
      "https://198.51.100.1/",
      "https://203.0.113.1/",
      `https://${MCAST_START}/`,
      `https://${BROADCAST}/`,
      // Obfuscated numeric IPv4 SSRF bypasses
      "https://0177.0.0.1/",
      "https://2130706433/",
      "https://0x7f000001/",
      "https://127.1/",
      "https://0xa9fea9fe/",
      // IPv6 literals (loopback, unspecified, ULA, link-local, IMDS, IPv4-mapped, doc, 6to4)
      "https://[::]/",
      "https://[::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:7f00:1]/",
      `https://[::ffff:${IMDS}]/`,
      `https://[::ffff:${PRIV_10_START}]/`,
      `https://[::ffff:${CGNAT_START}]/`,
      "https://[fd00:ec2::254]/",
      "https://[fc00::1]/",
      "https://[fe80::1]/",
      "https://[2001:db8::1]/",
      "https://[2002:7f00:0001::1]/",
      "https://[ff02::1]/",
    ];
    for (const url of blockedUrls) {
      assert.equal(
        isValidSafeHttpsUrl(url),
        false,
        `Expected unsafe HTTPS URL to be blocked: ${JSON.stringify(url)}`,
      );
    }
    assert.equal(isValidSafeHttpsUrl(null as unknown as string), false);
    assert.equal(isValidSafeHttpsUrl(undefined as unknown as string), false);
  });
});
