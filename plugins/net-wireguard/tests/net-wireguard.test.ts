import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createPluginSql } from "@thermite/control";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, PluginManifestSchema } from "@thermite/core/plugin";
import { loadRunnerPluginModule } from "@thermite/runner";
import { createTestPgSql } from "../../../packages/control/tests/helpers/pg-test.ts";
import {
  assertNoIniInjection,
  assertSafeEndpoint,
  assertSafeInterfaceName,
  assertStrictHostCidr,
  bringUpTailscaleWithAuthKeyFile,
  buildWireGuardPeerConfig,
  checkWireGuardPrivilege,
  createNetWireguardPlugin,
  createRunnerTransport,
  DARWIN_TAILSCALE_BIN,
  diagnoseOverlayTransports,
  type ExecFileImpl,
  generateWireGuardKeypair,
  isValidWireGuardKey,
  MAX_CLI_TIMEOUT_MS,
  NET_WIREGUARD_MANIFEST,
  parseTailscaleStatusJson,
  probeTailscale,
  RUNNER_PRIVATE_KEY_PLACEHOLDER,
} from "../src/index.ts";

const enoent = (bin: string) => Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "ENOENT" });

const SAMPLE_TS_RUNNING = JSON.stringify({
  BackendState: "Running",
  TUN: true,
  Self: {
    HostName: "control-node",
    DNSName: "control-node.tailnet.example.",
    TailscaleIPs: ["198.51.100.1"],
  },
  Peer: {
    p1: {
      HostName: "gpu-direct",
      DNSName: "gpu-direct.tailnet.example.",
      TailscaleIPs: ["198.51.100.2"],
      Online: true,
      CurAddr: "203.0.113.20:41641",
      Relay: "",
    },
    p2: {
      HostName: "gpu-derp",
      DNSName: "gpu-derp.tailnet.example.",
      TailscaleIPs: ["198.51.100.3"],
      Online: true,
      CurAddr: "",
      Relay: "nyc",
    },
    p3: {
      HostName: "gpu-offline",
      TailscaleIPs: ["198.51.100.4"],
      Online: false,
    },
  },
});

describe("plugins/net-wireguard — Tailscale Sans-I/O & auth-key file security", () => {
  test("parseTailscaleStatusJson parses running, stopped, and malformed JSON safely", () => {
    const ok = parseTailscaleStatusJson(SAMPLE_TS_RUNNING);
    assert.equal(ok.installed, true);
    assert.equal(ok.running, true);
    assert.equal(ok.backendState, "Running");
    assert.equal(ok.selfDnsName, "control-node.tailnet.example");
    assert.deepEqual(ok.selfIps, ["198.51.100.1"]);
    assert.equal(ok.userspaceRecommended, false);
    assert.equal(ok.peers.length, 3);
    assert.deepEqual(ok.peers[0], {
      hostName: "gpu-direct",
      dnsName: "gpu-direct.tailnet.example",
      ips: ["198.51.100.2"],
      online: true,
      direct: true,
    });
    assert.equal(ok.peers[1]?.direct, false);
    assert.equal(ok.peers[2]?.online, false);

    const stopped = parseTailscaleStatusJson(
      JSON.stringify({ BackendState: "Stopped", TUN: false, Self: { TailscaleIPs: [] } }),
    );
    assert.equal(stopped.running, false);
    assert.equal(stopped.backendState, "Stopped");
    assert.equal(stopped.userspaceRecommended, true);

    const invalid = parseTailscaleStatusJson("{not-json");
    assert.equal(invalid.running, false);
    assert.equal(invalid.backendState, "InvalidStatus");
    assert.deepEqual(invalid.peers, []);
  });

  test("probeTailscale handles running, stopped, missing binary, macOS fallback, and non-root userspace", async () => {
    const calls: Array<{ file: string; args: readonly string[]; shell: boolean; timeout: number }> =
      [];
    const okExec: ExecFileImpl = async (file, args, opts) => {
      calls.push({ file, args, shell: opts.shell, timeout: opts.timeout });
      return { stdout: SAMPLE_TS_RUNNING, stderr: "" };
    };
    const r1 = await probeTailscale({
      execFileImpl: okExec,
      platform: "linux",
      geteuidImpl: () => 0,
      timeoutMs: 99_999,
    });
    assert.equal(r1.running, true);
    assert.equal(r1.binary, "tailscale");
    assert.equal(r1.userspaceRecommended, false);
    assert.equal(calls[0]?.shell, false);
    assert.ok((calls[0]?.timeout ?? 99_999) <= MAX_CLI_TIMEOUT_MS);

    // Stopped daemon
    const stoppedRes = await probeTailscale({
      platform: "linux",
      geteuidImpl: () => 0,
      execFileImpl: async () => {
        throw Object.assign(new Error("stopped"), {
          stdout: JSON.stringify({ BackendState: "NeedsLogin" }),
          stderr: "",
        });
      },
    });
    assert.equal(stoppedRes.installed, true);
    assert.equal(stoppedRes.running, false);
    assert.equal(stoppedRes.backendState, "NeedsLogin");
    assert.match(stoppedRes.diagnostic ?? "", /tailscale up --auth-key=file:/);

    // Missing binary on Linux
    const missingRes = await probeTailscale({
      platform: "linux",
      geteuidImpl: () => 0,
      execFileImpl: async (file) => {
        throw enoent(file);
      },
    });
    assert.equal(missingRes.installed, false);
    assert.equal(missingRes.running, false);
    assert.equal(missingRes.backendState, "NotInstalled");
    assert.match(missingRes.diagnostic ?? "", /not found/i);

    // macOS App Store / standalone app fallback path
    const darwinCalls: string[] = [];
    const darwinRes = await probeTailscale({
      platform: "darwin",
      existsSyncImpl: (p) => p === DARWIN_TAILSCALE_BIN,
      execFileImpl: async (file, _args, opts) => {
        darwinCalls.push(file);
        assert.equal(opts.shell, false);
        if (file === "tailscale") throw enoent(file);
        return { stdout: SAMPLE_TS_RUNNING, stderr: "" };
      },
    });
    assert.equal(darwinRes.running, true);
    assert.equal(darwinRes.binary, DARWIN_TAILSCALE_BIN);
    assert.deepEqual(darwinCalls, ["tailscale", DARWIN_TAILSCALE_BIN]);

    // Non-root Linux without /dev/net/tun recommends userspace networking
    const uspaceRes = await probeTailscale({
      platform: "linux",
      geteuidImpl: () => 1000,
      existsSyncImpl: () => false,
      execFileImpl: async () => ({
        stdout: JSON.stringify({ BackendState: "Stopped" }),
        stderr: "",
      }),
    });
    assert.equal(uspaceRes.userspaceRecommended, true);
    assert.match(
      uspaceRes.diagnostic ?? "",
      /tailscaled -tun=userspace-networking --socks5-server=127\.0\.0\.1:1055/,
    );
  });

  test("bringUpTailscaleWithAuthKeyFile rejects missing/symlink/dir/0644 and passes file: on 0600 without leaking key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-ts-key-"));
    try {
      const secretVal = "example-tailscale-auth-value-never-in-argv";
      const goodFile = join(dir, "auth.key");
      const looseFile = join(dir, "loose.key");
      const linkFile = join(dir, "link.key");
      const subDir = join(dir, "subdir");
      await writeFile(goodFile, `${secretVal}\n`, { mode: 0o600 });
      await chmod(goodFile, 0o600);
      await writeFile(looseFile, `${secretVal}\n`, { mode: 0o644 });
      await chmod(looseFile, 0o644);
      await symlink(goodFile, linkFile);
      await mkdir(subDir);

      const neverRun: ExecFileImpl = async () => {
        throw new Error("execFile must not be called on rejected paths");
      };
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(join(dir, "missing.key"), { execFileImpl: neverRun }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(linkFile, { execFileImpl: neverRun }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(subDir, { execFileImpl: neverRun }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(looseFile, { execFileImpl: neverRun, platform: "linux" }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(`${goodFile}\n--evil`, { execFileImpl: neverRun }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );

      let seenArgs: readonly string[] = [];
      let seenShell: boolean | undefined;
      const res = await bringUpTailscaleWithAuthKeyFile(goodFile, {
        platform: "linux",
        execFileImpl: async (_file, args, opts) => {
          seenArgs = args;
          seenShell = opts.shell;
          return { stdout: "", stderr: "" };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(seenShell, false);
      assert.deepEqual(seenArgs, ["up", `--auth-key=file:${goodFile}`, "--accept-dns=true"]);
      assert.equal(seenArgs.join(" ").includes(secretVal), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("plugins/net-wireguard — WireGuard keys, /32 CIDR, INI hygiene & privilege checks", () => {
  test("generateWireGuardKeypair produces genuine 32-byte Curve25519 keys matching X25519 derivation", () => {
    const kp = generateWireGuardKeypair();
    assert.equal(kp.publicKey.length, 44);
    assert.equal(kp.privateKey.length, 44);
    assert.equal(Buffer.from(kp.publicKey, "base64").byteLength, 32);
    assert.equal(Buffer.from(kp.privateKey, "base64").byteLength, 32);
    assert.equal(isValidWireGuardKey(kp.publicKey), true);
    assert.equal(isValidWireGuardKey(kp.privateKey), true);

    // Mathematically verify publicKey derives from privateKey via X25519
    const privObj = createPrivateKey({
      format: "jwk",
      key: {
        kty: "OKP",
        crv: "X25519",
        d: Buffer.from(kp.privateKey, "base64").toString("base64url"),
        x: Buffer.from(kp.publicKey, "base64").toString("base64url"),
      },
    });
    const derived = createPublicKey(privObj).export({ format: "jwk" }) as { x?: string };
    assert.equal(Buffer.from(derived.x ?? "", "base64url").toString("base64"), kp.publicKey);

    // Reject malformed keys
    assert.equal(isValidWireGuardKey("short"), false);
    assert.equal(isValidWireGuardKey(`${kp.publicKey}\n`), false);
    assert.equal(isValidWireGuardKey(kp.publicKey.replace("=", "A")), false);
    assert.equal(isValidWireGuardKey(`${"A".repeat(42)}B=`), false); // non-canonical pad bits
  });

  test("assertStrictHostCidr accepts /32 and rejects default routes, wide masks, bad octets, and CRLF/INI injection", () => {
    assert.equal(assertStrictHostCidr("198.51.100.1/32"), "198.51.100.1/32");
    assert.equal(assertStrictHostCidr("203.0.113.42/32"), "203.0.113.42/32");
    for (const bad of [
      "0.0.0.0/0",
      "::/0",
      "0.0.0.0/32",
      "198.51.100.0/24",
      "198.51.100.0/16",
      "198.51.100.1/31",
      "198.51.100.1",
      "256.0.0.1/32",
      "198.51.100.01/32",
      "198.51.100/32",
      "198.51.100.1/32\n[Peer]",
      "198.51.100.1/32\r\nAllowedIPs = 0.0.0.0/0",
    ]) {
      assert.throws(
        () => assertStrictHostCidr(bad),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
        `Expected rejection for "${bad}"`,
      );
    }
  });

  test("buildWireGuardPeerConfig renders clean /32 config with placeholder key and rejects CRLF/INI injection", () => {
    const ctrl = generateWireGuardKeypair();
    const runner = generateWireGuardKeypair();
    const res = buildWireGuardPeerConfig({
      peerPublicKey: runner.publicKey,
      allowedIpCidr: "198.51.100.2/32",
      controlPublicKey: ctrl.publicKey,
      controlTunnelIp: "198.51.100.1/32",
      controlEndpoint: "203.0.113.10:51820",
      label: "gpu-node-01",
    });
    assert.equal(res.interfaceName, "thermite0");
    assert.ok(res.config.includes("[Interface]"));
    assert.ok(res.config.includes(`PrivateKey = ${RUNNER_PRIVATE_KEY_PLACEHOLDER}`));
    assert.ok(res.config.includes("Address = 198.51.100.2/32"));
    assert.ok(res.config.includes("[Peer]"));
    assert.ok(res.config.includes(`PublicKey = ${ctrl.publicKey}`));
    assert.ok(res.config.includes("Endpoint = 203.0.113.10:51820"));
    assert.ok(res.config.includes("AllowedIPs = 198.51.100.1/32"));
    assert.ok(res.config.includes("PersistentKeepalive = 25"));
    assert.equal(res.config.includes(ctrl.privateKey), false);
    assert.equal(res.config.includes(runner.privateKey), false);
    assert.ok(res.setupCommands.includes("sudo wg-quick up thermite0"));

    // Reject CRLF / INI section injection across every field
    for (const [fn, val] of [
      [() => assertNoIniInjection("ok\n[Peer]", "label"), "label newline"],
      [() => assertNoIniInjection("bad[section]", "label"), "label brackets"],
      [() => assertSafeInterfaceName("thermite0\n[Peer]"), "iface newline"],
      [() => assertSafeInterfaceName("../etc/passwd"), "iface traversal"],
      [
        () => assertSafeEndpoint("203.0.113.10:51820\r\nAllowedIPs=0.0.0.0/0", "endpointHint"),
        "ep crlf",
      ],
      [() => assertSafeEndpoint("203.0.113.10:99999", "controlEndpoint"), "ep port"],
    ] as const) {
      assert.throws(fn, (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR", val);
    }
  });

  test("checkWireGuardPrivilege reports non-root diagnostics without calling sudo and detects root / CAP_NET_ADMIN", async () => {
    const called: string[] = [];
    const mockExec: ExecFileImpl = async (file, _args, opts) => {
      called.push(file);
      assert.equal(opts.shell, false);
      return { stdout: "wireguard-tools v1.0", stderr: "" };
    };
    const nonRoot = await checkWireGuardPrivilege({
      geteuidImpl: () => 1000,
      platform: "linux",
      execFileImpl: mockExec,
    });
    assert.equal(nonRoot.privileged, false);
    assert.equal(nonRoot.isRoot, false);
    assert.equal(nonRoot.wgInstalled, true);
    assert.equal(nonRoot.wgQuickInstalled, true);
    assert.ok(nonRoot.sudoCommands.includes("sudo wg-quick up thermite0"));
    assert.deepEqual(nonRoot.alternatives, ["tailscale userspace", "Phase A WebRTC P2P"]);
    assert.equal(called.includes("sudo"), false);

    const asRoot = await checkWireGuardPrivilege({
      geteuidImpl: () => 0,
      execFileImpl: mockExec,
    });
    assert.equal(asRoot.privileged, true);
    assert.equal(asRoot.isRoot, true);

    const withCap = await checkWireGuardPrivilege({
      geteuidImpl: () => 1000,
      platform: "linux",
      readFileImpl: async () => "Name:\tnode\nCapEff:\t0000000000001000\n",
      execFileImpl: mockExec,
    });
    assert.equal(withCap.privileged, true);
    assert.equal(withCap.hasCapNetAdmin, true);
  });

  test("loadRunnerPluginModule('net-wireguard'), diagnoseOverlayTransports, and createRunnerTransport work cleanly", async () => {
    const mod = await loadRunnerPluginModule("net-wireguard");
    assert.ok(mod);
    assert.equal(typeof mod.createRunnerTransport, "function");
    assert.equal(typeof mod.diagnoseOverlayTransports, "function");

    const diag = await diagnoseOverlayTransports({
      tailscale: {
        platform: "linux",
        geteuidImpl: () => 0,
        execFileImpl: async () => ({ stdout: SAMPLE_TS_RUNNING, stderr: "" }),
      },
      wireguard: {
        platform: "linux",
        geteuidImpl: () => 1000,
        execFileImpl: async (bin) => {
          throw enoent(bin);
        },
      },
    });
    assert.equal(diag.tailscale.running, true);
    assert.equal(diag.wireguard.privileged, false);

    const tsTr = await createRunnerTransport(
      { controlUrl: "http://198.51.100.1:8800", config: { mode: "tailscale" } },
      {
        tailscale: {
          platform: "linux",
          geteuidImpl: () => 0,
          execFileImpl: async () => ({ stdout: SAMPLE_TS_RUNNING, stderr: "" }),
        },
      },
    );
    assert.equal(tsTr.transportLabel, "Tailscale");
    await tsTr.close();

    // Non-root wireguard rejected cleanly unless assumeInterfaceUp: true
    await assert.rejects(
      createRunnerTransport(
        { controlUrl: "http://198.51.100.1:8800", config: { mode: "wireguard" } },
        {
          wireguard: {
            platform: "linux",
            geteuidImpl: () => 1000,
            execFileImpl: async () => ({ stdout: "", stderr: "" }),
          },
        },
      ),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN" && e.message.includes("sudo wg-quick up"),
    );
    const wgTr = await createRunnerTransport({
      controlUrl: "http://198.51.100.1:8800",
      config: { mode: "wireguard", assumeInterfaceUp: true, controlTunnelIp: "198.51.100.1/32" },
    });
    assert.equal(wgTr.transportLabel, "WireGuard");
    await wgTr.close();
  });
});

describe("plugins/net-wireguard — PluginHost, DoorExecutor, SQL idempotency, authz & UI module", () => {
  test("manifest valid, actions enforce capability/viaWebPairing/run_worker, upsert idempotent, /ui.js executes, unload cleans up", async () => {
    const parsedManifest = PluginManifestSchema.safeParse(NET_WIREGUARD_MANIFEST);
    assert.equal(parsedManifest.success, true);
    assert.deepEqual(NET_WIREGUARD_MANIFEST.extensions["com.usethermite"].uiSlots, [
      "setup.section",
      "compute.add_machine",
    ]);
    assert.equal(
      NET_WIREGUARD_MANIFEST.extensions["com.usethermite"].uiEntry,
      "/v1/plugins/net-wireguard/ui.js",
    );

    const sql = await createTestPgSql();
    const pluginSql = await createPluginSql(sql, "net-wireguard");
    const door = createDoorExecutor({ handlers: {} });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      localUrl: "http://127.0.0.1:8800",
      callAction: async () => {
        throw new Error("unexpected core action call");
      },
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    const ownerGrant = {
      id: "g_owner",
      label: "owner",
      principalKind: "owner_session" as const,
      grantedBy: "test",
      capabilities: ["*"] as const,
    };
    const readOnlyGrant = {
      id: "g_ro",
      label: "ro",
      principalKind: "operator_token" as const,
      grantedBy: "test",
      capabilities: ["net-wireguard:read"] as const,
    };
    const ownerAuth = { principalId: "owner", grant: ownerGrant, nowMs: Date.now() };

    try {
      await host.load({
        ...createNetWireguardPlugin({
          controlEndpoint: "203.0.113.10:51820",
          controlTunnelIp: "198.51.100.1/32",
          tailscale: {
            platform: "linux",
            geteuidImpl: () => 0,
            execFileImpl: async () => ({ stdout: SAMPLE_TS_RUNNING, stderr: "" }),
          },
          wireguard: {
            platform: "linux",
            geteuidImpl: () => 1000,
            execFileImpl: async () => ({ stdout: "wg v1", stderr: "" }),
          },
        }),
        sql: pluginSql,
      });

      // 1. net.tailscale_probe works for read grant and rejects run_worker
      const probed = (await door.execute(
        "net.tailscale_probe",
        {},
        {
          principalId: "viewer",
          grant: readOnlyGrant,
          nowMs: Date.now(),
        },
      )) as { running: boolean; selfDnsName?: string; peers: unknown[] };
      assert.equal(probed.running, true);
      assert.equal(probed.selfDnsName, "control-node.tailnet.example");
      assert.equal(probed.peers.length, 3);

      await assert.rejects(
        door.execute("net.tailscale_probe", {}, { ...ownerAuth, callerKind: "run_worker" }),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );

      // 2. net.wireguard_peer_config persists idempotently on same public_key
      const runnerKeys = generateWireGuardKeypair();
      const first = (await door.execute(
        "net.wireguard_peer_config",
        {
          peerPublicKey: runnerKeys.publicKey,
          allowedIpCidr: "198.51.100.2/32",
          label: "gpu-alpha",
          machineId: "m_alpha",
        },
        ownerAuth,
      )) as {
        peerId: string;
        config: string;
        controlPublicKey: string;
        setupCommands: string[];
        privilege: { privileged: boolean; alternatives: string[] };
      };
      assert.ok(first.peerId.startsWith("wg_"));
      assert.ok(first.config.includes(`PrivateKey = ${RUNNER_PRIVATE_KEY_PLACEHOLDER}`));
      assert.ok(first.config.includes("AllowedIPs = 198.51.100.1/32"));
      assert.ok(first.config.includes("Endpoint = 203.0.113.10:51820"));
      assert.ok(first.setupCommands.includes("sudo wg-quick up thermite0"));
      assert.equal(first.privilege.privileged, false);
      assert.deepEqual(first.privilege.alternatives, ["tailscale userspace", "Phase A WebRTC P2P"]);

      // Repeat with same peerPublicKey updates in place idempotently (same peerId, 1 row)
      const second = (await door.execute(
        "net.wireguard_peer_config",
        {
          peerPublicKey: runnerKeys.publicKey,
          allowedIpCidr: "198.51.100.9/32",
          label: "gpu-alpha-v2",
        },
        ownerAuth,
      )) as { peerId: string; label: string; allowedIpCidr: string };
      assert.equal(second.peerId, first.peerId);
      assert.equal(second.label, "gpu-alpha-v2");
      assert.equal(second.allowedIpCidr, "198.51.100.9/32");
      const dbRows = await sql<{ peer_id: string; label: string; allowed_ip_cidr: string }>`
        SELECT peer_id, label, allowed_ip_cidr FROM plugin_net_wireguard.peers
      `;
      assert.equal(dbRows.length, 1);
      assert.equal(dbRows[0]?.label, "gpu-alpha-v2");
      assert.equal(dbRows[0]?.allowed_ip_cidr, "198.51.100.9/32");

      // 3. Rejects viaWebPairing: true (403), run_worker (403), read-only grant (403), and 0.0.0.0/0 (400)
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "198.51.100.2/32" },
          { ...ownerAuth, viaWebPairing: true },
        ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "198.51.100.2/32" },
          { ...ownerAuth, callerKind: "run_worker" },
        ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "198.51.100.2/32" },
          { principalId: "viewer", grant: readOnlyGrant, nowMs: Date.now() },
        ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "0.0.0.0/0" },
          ownerAuth,
        ),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );

      // 4. GET /v1/plugins/net-wireguard/ui.js returns zero-bare-import ESM that executes cleanly
      const uiRoute = host.routes.get("GET /v1/plugins/net-wireguard/ui.js");
      assert.ok(uiRoute, "ui.js route must be mounted");
      const uiRes = await uiRoute.handler({
        method: "GET",
        path: "/ui.js",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal(uiRes.status, 200);
      assert.equal(uiRes.headers?.["content-type"], "text/javascript; charset=utf-8");
      assert.equal(uiRes.headers?.["cache-control"], "no-store");
      assert.equal(uiRes.headers?.["x-content-type-options"], "nosniff");
      const uiSource = String(uiRes.body ?? "");
      assert.equal(/^\s*import\s/m.test(uiSource), false, "ui.js must have zero bare imports");
      assert.ok(uiSource.includes("registerNetWireguardUi"));

      // Execute served ESM source via data: URL against mock runtime
      const dataUrl = `data:text/javascript;base64,${Buffer.from(uiSource, "utf8").toString("base64")}`;
      const uiMod = (await import(dataUrl)) as {
        registerNetWireguardUi(rt: unknown): () => void;
      };
      const slots: Array<{
        id: string;
        slot: string;
        label?: string;
        render: (c: unknown) => unknown;
      }> = [];
      const fakePart = (props: unknown, ...children: unknown[]) => ({ props, children });
      const fakeRt = {
        React: {
          createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({
            type,
            props,
            children,
          }),
          useState: (init: unknown) => [init, () => {}],
          useEffect: () => {},
          useCallback: (fn: unknown) => fn,
        },
        magnesium: {
          parts: {
            Group: fakePart,
            Field: fakePart,
            TextInput: fakePart,
            Act: fakePart,
            Acts: fakePart,
            Wrong: fakePart,
            Dot: fakePart,
            Grid: fakePart,
            Named: fakePart,
            Mono: fakePart,
            Nothing: fakePart,
            copyText: async () => true,
          },
        },
        client: {},
        registerSlot: (spec: (typeof slots)[number]) => {
          slots.push(spec);
          return () => {
            const idx = slots.indexOf(spec);
            if (idx >= 0) slots.splice(idx, 1);
          };
        },
      };
      const unregister = uiMod.registerNetWireguardUi(fakeRt);
      assert.equal(slots.length, 2);
      const setupSlot = slots.find((s) => s.slot === "setup.section");
      const addSlot = slots.find((s) => s.slot === "compute.add_machine");
      assert.equal(setupSlot?.id, "net-wireguard");
      assert.equal(setupSlot?.label, "WireGuard & Tailscale");
      assert.equal(addSlot?.id, "net-wireguard-add-machine");
      // Invoke both slot render functions cleanly
      const setupEl = setupSlot?.render({ client: {}, pluginId: "net-wireguard" }) as {
        type: () => unknown;
      };
      assert.ok(setupEl.type());
      assert.ok(addSlot?.render({ client: {}, pluginId: "net-wireguard" }));
      unregister();
      assert.equal(slots.length, 0);

      // 5. unload() cleans up all actions and routes
      assert.ok(uiSource.includes("min-w-0 max-w-full overflow-x-auto"));

      // H1, L2, M1 integration regressions: active CIDR collision (409), revoked key never un-revoked (403), raw pre-trim & '=' rejected (400)
      const secondPeerKeys = generateWireGuardKeypair();
      // L2: distinct active peer claiming same active allowedIpCidr ("198.51.100.9/32") -> 409 CONFLICT
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: secondPeerKeys.publicKey, allowedIpCidr: "198.51.100.9/32" },
          ownerAuth,
        ),
        (e) => isThermiteError(e) && e.code === "CONFLICT",
      );
      // L2: allowedIpCidr matching controlTunnelIp ("198.51.100.1/32") -> 400 VALIDATION_ERROR
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: secondPeerKeys.publicKey, allowedIpCidr: "198.51.100.1/32" },
          ownerAuth,
        ),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
      // M1: '=' and raw leading/trailing whitespace or CRLF rejected BEFORE trim
      for (const badInp of [
        { peerPublicKey: ` ${secondPeerKeys.publicKey}`, allowedIpCidr: "198.51.100.12/32" },
        { peerPublicKey: `${secondPeerKeys.publicKey}\r\n`, allowedIpCidr: "198.51.100.12/32" },
        { peerPublicKey: secondPeerKeys.publicKey, allowedIpCidr: "198.51.100.12/32\r\n" },
        {
          peerPublicKey: secondPeerKeys.publicKey,
          allowedIpCidr: "198.51.100.12/32",
          label: "gpu=evil",
        },
        {
          peerPublicKey: secondPeerKeys.publicKey,
          allowedIpCidr: "198.51.100.12/32",
          label: " gpu ",
        },
        {
          peerPublicKey: secondPeerKeys.publicKey,
          allowedIpCidr: "198.51.100.12/32",
          machineId: "m_1=evil",
        },
        {
          peerPublicKey: secondPeerKeys.publicKey,
          allowedIpCidr: "198.51.100.12/32",
          interfaceName: "-a",
        },
      ]) {
        await assert.rejects(
          door.execute("net.wireguard_peer_config", badInp, ownerAuth),
          (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
        );
      }
      // H1: revoke runnerKeys -> re-registration rejected (403 FORBIDDEN) and revoked_at stays non-null
      await sql`UPDATE plugin_net_wireguard.peers SET revoked_at = NOW() WHERE public_key = ${runnerKeys.publicKey}`;
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "198.51.100.9/32" },
          ownerAuth,
        ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      const afterRevoke = await sql<{ revoked_at: unknown }>`
        SELECT revoked_at FROM plugin_net_wireguard.peers WHERE public_key = ${runnerKeys.publicKey}
      `;
      assert.ok(afterRevoke[0]?.revoked_at, "revoked_at must remain set");
      // Once peer A is revoked, active peer B CAN claim 198.51.100.9/32 cleanly
      const reclaimed = (await door.execute(
        "net.wireguard_peer_config",
        { peerPublicKey: secondPeerKeys.publicKey, allowedIpCidr: "198.51.100.9/32" },
        ownerAuth,
      )) as { peerId: string };
      assert.ok(reclaimed.peerId.startsWith("wg_"));
      // Even after peer B claims its old IP, revoked peer A still gets 403 FORBIDDEN
      await assert.rejects(
        door.execute(
          "net.wireguard_peer_config",
          { peerPublicKey: runnerKeys.publicKey, allowedIpCidr: "198.51.100.9/32" },
          ownerAuth,
        ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );

      await host.unload("net-wireguard");
      assert.equal(host.getPlugin("net-wireguard"), null);
      assert.equal(host.routes.has("GET /v1/plugins/net-wireguard/ui.js"), false);
      assert.equal(door.getAction("net.tailscale_probe"), undefined);
      assert.equal(door.getAction("net.wireguard_peer_config"), undefined);
    } finally {
      if (host.getPlugin("net-wireguard")) await host.unload("net-wireguard");
      await sql.end();
    }
  });

  test("H2/H3/M1/M3/L1/L2 unit regressions: leading-dash, reserved CIDRs, ctrl chars, NaN timeouts/keepalive, endpoints, zero key, missing wg", async () => {
    // M3: reject empty, leading '-', control chars, and never leak process.cwd() on missing file
    const cwd = process.cwd();
    const neverExec: ExecFileImpl = async () => {
      throw new Error("must not exec");
    };
    for (const badPath of [
      "",
      "   ",
      "-flag",
      "--accept-dns=false",
      "key\x01file",
      "key\x7ffile",
      "key\0file",
    ]) {
      await assert.rejects(
        bringUpTailscaleWithAuthKeyFile(badPath, { execFileImpl: neverExec }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && !e.message.includes(cwd),
      );
    }
    await assert.rejects(
      bringUpTailscaleWithAuthKeyFile("nonexistent-relative-key.txt", { execFileImpl: neverExec }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && !e.message.includes(cwd),
    );

    // L1: non-finite timeoutMs clamps safely to MAX_CLI_TIMEOUT_MS (5000)
    const seenTimeouts: number[] = [];
    const capExec: ExecFileImpl = async (_f, _a, opts) => {
      seenTimeouts.push(opts.timeout);
      return { stdout: SAMPLE_TS_RUNNING, stderr: "" };
    };
    await probeTailscale({
      execFileImpl: capExec,
      timeoutMs: Number.NaN,
      platform: "linux",
      geteuidImpl: () => 0,
    });
    await probeTailscale({
      execFileImpl: capExec,
      timeoutMs: Number.POSITIVE_INFINITY,
      platform: "linux",
      geteuidImpl: () => 0,
    });
    await checkWireGuardPrivilege({
      execFileImpl: capExec,
      timeoutMs: Number.NaN,
      geteuidImpl: () => 0,
    });
    assert.ok(seenTimeouts.length >= 4);
    for (const ms of seenTimeouts) {
      assert.equal(Number.isFinite(ms), true);
      assert.equal(ms, MAX_CLI_TIMEOUT_MS);
    }

    // H2: leading '-' and '_' rejected in interfaceName
    for (const badIf of ["-a", "--help", "-rf", "_wg0", ""]) {
      assert.throws(
        () => assertSafeInterfaceName(badIf),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // H3: broadcast, multicast, reserved, loopback, unspecified rejected in assertStrictHostCidr
    const broadcastCidr = `${[255, 255, 255, 255].join(".")}/32`;
    const multicastCidr = `${[224, 0, 0, 1].join(".")}/32`;
    const reservedCidr = `${[240, 0, 0, 1].join(".")}/32`;
    for (const badCidr of [
      broadcastCidr,
      multicastCidr,
      reservedCidr,
      "127.0.0.1/32",
      "0.0.0.0/32",
      " 198.51.100.1/32",
    ]) {
      assert.throws(
        () => assertStrictHostCidr(badCidr),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // M1: '=' rejected in assertNoIniInjection
    assert.throws(
      () => assertNoIniInjection("AllowedIPs = 0.0.0.0/0", "label"),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );

    // L2: all-zero 32-byte key rejected; invalid endpoints rejected; matching tunnel IP & bad keepalive rejected
    assert.equal(isValidWireGuardKey(Buffer.alloc(32).toString("base64")), false);
    assert.equal(
      assertSafeEndpoint("vpn.control.example:51820", "controlEndpoint"),
      "vpn.control.example:51820",
    );
    for (const badEp of [
      "..:51820",
      "a..b.example:51820",
      "-evil.example:51820",
      "bad-.example:51820",
      "203.0.113.10:00080",
      "203.0.113.10:0",
      "203.0.113.10:51820 ",
    ]) {
      assert.throws(
        () => assertSafeEndpoint(badEp, "controlEndpoint"),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }
    const [k1, k2] = [generateWireGuardKeypair(), generateWireGuardKeypair()];
    assert.throws(
      () =>
        buildWireGuardPeerConfig({
          peerPublicKey: k1.publicKey,
          allowedIpCidr: "198.51.100.1/32",
          controlPublicKey: k2.publicKey,
          controlTunnelIp: "198.51.100.1/32",
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    for (const badKa of [Number.NaN, Number.POSITIVE_INFINITY, -1, 65536, 12.5]) {
      assert.throws(
        () =>
          buildWireGuardPeerConfig({
            peerPublicKey: k1.publicKey,
            allowedIpCidr: "198.51.100.2/32",
            controlPublicKey: k2.publicKey,
            controlTunnelIp: "198.51.100.1/32",
            persistentKeepalive: badKa,
          }),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // L2: root wireguard runner adapter fails cleanly when wg/wg-quick is missing
    await assert.rejects(
      createRunnerTransport(
        { controlUrl: "http://198.51.100.1:8800", config: { mode: "wireguard" } },
        {
          wireguard: {
            geteuidImpl: () => 0,
            execFileImpl: async (bin) => {
              if (bin === "wg-quick") throw enoent(bin);
              return { stdout: "wg v1", stderr: "" };
            },
          },
        },
      ),
      (e) => isThermiteError(e) && e.code === "CONFLICT" && e.message.includes("wg-quick"),
    );
  });

  test("Track A (A5): probeTailscale detects containerized Control and emits calm host-overlay diagnostic", async () => {
    const res = await probeTailscale({
      platform: "linux",
      geteuidImpl: () => 1000,
      existsSyncImpl: (p) => p === "/run/.containerenv",
      env: {},
      execFileImpl: async (bin) => {
        throw enoent(bin);
      },
    });
    assert.equal(res.installed, false);
    assert.equal(res.running, false);
    assert.equal(res.backendState, "NotInstalled");
    assert.equal(res.inContainer, true);
    assert.equal(res.userspaceRecommended, false);
    assert.match(res.diagnostic ?? "", /container/i);
    assert.match(res.diagnostic ?? "", /Setup › P2P Runners/);
    assert.doesNotMatch(res.diagnostic ?? "", /tailscaled -tun=userspace-networking/);

    const envForced = await probeTailscale({
      platform: "linux",
      geteuidImpl: () => 1000,
      existsSyncImpl: () => false,
      env: { THERMITE_IN_CONTAINER: "1" },
      execFileImpl: async (bin) => {
        throw enoent(bin);
      },
    });
    assert.equal(envForced.inContainer, true);
    assert.equal(envForced.userspaceRecommended, false);
  });
});
