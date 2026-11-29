import assert from "node:assert/strict";
import test from "node:test";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  COMPUTE_SSH_MANIFEST,
  createSshComputeDriver,
  createSshComputePlugin,
  type SshExecRequest,
  type SshExecResult,
  type SshTargetConfig,
} from "../src/index.ts";

const OWNER_GRANT = createGrantFromProfile({
  id: "grant-owner-test",
  label: "test-owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

const ALPHA_TARGET: SshTargetConfig = {
  id: "gpu-alpha",
  label: "GPU Alpha Node",
  host: "203.0.113.10",
  port: 2222,
  user: "runner",
  identityFile: "/etc/thermite/ssh/id_ed25519",
  strictHostKeyChecking: "yes",
  wallMode: "container",
  runnerDir: "/var/lib/thermite/runner",
};

const BETA_TARGET: SshTargetConfig = {
  id: "cpu-beta",
  label: "CPU Beta Node",
  host: "runner-beta.example",
  user: "ops_user",
  runnerDir: "~/.config/thermite/runner",
};

const IPV6_TARGET: SshTargetConfig = {
  id: "ipv6-node",
  label: "IPv6 Loopback Node",
  host: "[::1]",
  user: "ops",
};

const SAMPLE_TARGETS: readonly SshTargetConfig[] = [ALPHA_TARGET, BETA_TARGET];

async function loadSshPlugin(opts: {
  targets?: readonly SshTargetConfig[];
  settings?: Record<string, string>;
  exec: (req: SshExecRequest) => Promise<SshExecResult>;
}) {
  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["compute-ssh"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) =>
      door.execute(name, input, {
        principalId: "plugin:compute-ssh",
        grant,
        nowMs: Date.now(),
      }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const plugin = createSshComputePlugin({
    ...(opts.targets ? { targets: opts.targets } : {}),
    exec: opts.exec,
  });
  await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    settings: opts.settings,
  });
  const compute = host.computes.get(COMPUTE_SSH_MANIFEST.name);
  assert.ok(compute, "compute-ssh should register via t.registerCompute");
  return { host, door, compute };
}

test("compute-ssh loads via PluginHost, discovers targets, provisions, enrolls via stdin/env without --token argv, and terminates idempotently", async () => {
  const calls: SshExecRequest[] = [];
  const joinToken = "tok-join-synthetic-alpha-9f2a";
  const { host, door, compute } = await loadSshPlugin({
    settings: { targets: JSON.stringify(SAMPLE_TARGETS) },
    exec: async (req) => {
      calls.push(req);
      const remoteCmd = req.args.at(-1) ?? "";
      const dest = req.args.at(-2) ?? "";
      if (remoteCmd === "true") {
        if (dest === "runner@203.0.113.10") return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 255, stdout: "", stderr: "Connection timed out" };
      }
      if (remoteCmd === "node -v && thermite --version") {
        return { exitCode: 0, stdout: "v22.20.0\n1.0.0\n", stderr: "" };
      }
      if (remoteCmd.includes("thermite join")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            machineId: "mach-ssh-001",
            wallProof: { passed: true, wallPlugin: "wall-container", detail: "ok" },
          }),
          stderr: "",
        };
      }
      if (remoteCmd.startsWith("thermite leave")) {
        return { exitCode: 0, stdout: JSON.stringify({ removed: [] }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected command: ${remoteCmd}` };
    },
  });

  // 1. Discover via ComputePlugin and Door action
  const discovered = await compute.discover();
  assert.deepEqual(discovered, [
    { id: "gpu-alpha", label: "GPU Alpha Node", kind: "ssh", available: true },
    { id: "cpu-beta", label: "CPU Beta Node", kind: "ssh", available: false },
  ]);
  const probeCall = calls[0];
  assert.ok(probeCall);
  assert.equal(probeCall.file, "ssh");
  assert.ok(probeCall.signal instanceof AbortSignal);
  assert.ok(probeCall.args.includes("BatchMode=yes"));
  assert.ok(probeCall.args.includes("ConnectTimeout=5"));
  assert.ok(probeCall.args.includes("StrictHostKeyChecking=yes"));
  assert.ok(probeCall.args.includes("-i"));
  assert.ok(probeCall.args.includes("/etc/thermite/ssh/id_ed25519"));
  assert.equal(probeCall.args.at(-3), "--");
  assert.equal(probeCall.args.at(-2), "runner@203.0.113.10");
  assert.equal(probeCall.args.at(-1), "true");

  const actionDiscover = (await door.execute(
    "compute-ssh.discover",
    {},
    { principalId: "owner-1", grant: OWNER_GRANT, nowMs: Date.now() },
  )) as { targets: unknown[] };
  assert.equal(actionDiscover.targets.length, 2);

  // 2. Provision
  const inst = await compute.provision({ targetId: "gpu-alpha", label: "alpha-runner" });
  assert.match(inst.instanceId, /^ssh_gpu-alpha_[0-9a-f]{12}$/);
  assert.equal(inst.targetId, "gpu-alpha");
  assert.equal(inst.status, "provisioned");

  // 3. Enroll: verify token NEVER in local or remote argv (strictly stdin -> exported env)
  const enrollStartIdx = calls.length;
  const enrolled = await compute.enroll(
    inst.instanceId,
    joinToken,
    "https://control.example:8443/",
  );
  assert.deepEqual(enrolled, { machineId: "mach-ssh-001" });

  const enrollCall = calls[enrollStartIdx];
  assert.ok(enrollCall);
  assert.equal(enrollCall.stdin, `${joinToken}\n`);
  for (const arg of enrollCall.args) {
    assert.equal(arg.includes(joinToken), false, "joinToken must NEVER appear in ssh argv");
  }
  const enrollRemote = enrollCall.args.at(-1) ?? "";
  assert.ok(enrollRemote.includes("read -r THERMITE_JOIN_TOKEN"));
  assert.ok(enrollRemote.includes("export THERMITE_JOIN_TOKEN"));
  assert.ok(enrollRemote.includes("exec thermite join 'https://control.example:8443' --json"));
  assert.equal(enrollRemote.includes("--token"), false, "remote argv must not carry --token");
  assert.ok(enrollRemote.includes("--name 'alpha-runner'"));
  assert.ok(enrollRemote.includes("--config-dir '/var/lib/thermite/runner'"));
  assert.ok(enrollRemote.includes("--wall 'container'"));

  // 4. Terminate + idempotent second call
  const beforeLeave = calls.length;
  await compute.terminate(inst.instanceId);
  assert.equal(calls.length, beforeLeave + 1);
  const leaveRemote = calls[beforeLeave]?.args.at(-1) ?? "";
  assert.ok(leaveRemote.includes("thermite leave"));
  assert.ok(leaveRemote.includes("--config-dir '/var/lib/thermite/runner'"));
  assert.ok(leaveRemote.includes("--machine-id 'mach-ssh-001'"));

  await compute.terminate(inst.instanceId);
  assert.equal(calls.length, beforeLeave + 1, "second terminate must be idempotent no-op");

  // 5. Cleanup via unload aborts wired signal
  await host.unload(COMPUTE_SSH_MANIFEST.name);
  assert.equal(probeCall.signal.aborted, true);
  assert.equal(host.computes.get(COMPUTE_SSH_MANIFEST.name), undefined);
  assert.equal(host.actions.get("compute-ssh.discover"), undefined);
});

test("compute-ssh expands ~/ runnerDir safely via $HOME and strips brackets on IPv6 targets", async () => {
  const calls: SshExecRequest[] = [];
  const driver = createSshComputeDriver({
    targets: [BETA_TARGET, IPV6_TARGET],
    exec: async (req) => {
      calls.push(req);
      const cmd = req.args.at(-1) ?? "";
      if (cmd.includes("thermite join")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ machineId: "mach-tilde-1", wallProof: { passed: true } }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "v22\n", stderr: "" };
    },
  });

  // IPv6 destination strips brackets for OpenSSH (`ops@::1`, never `ops@[::1]`)
  await driver.discover();
  assert.equal(calls[1]?.args.at(-2), "ops@::1");

  // Leading ~/ runnerDir expands via "$HOME"/'...' on join and leave
  const inst = await driver.provision({ targetId: "cpu-beta" });
  await driver.enroll(inst.instanceId, "tok-tilde-001", "http://127.0.0.1:8800");
  const joinCmd = calls.at(-1)?.args.at(-1) ?? "";
  assert.ok(joinCmd.includes(`--config-dir "$HOME"/'.config/thermite/runner'`));
  assert.equal(joinCmd.includes(`'~/.config`), false);

  await driver.terminate(inst.instanceId);
  const leaveCmd = calls.at(-1)?.args.at(-1) ?? "";
  assert.ok(leaveCmd.includes(`--config-dir "$HOME"/'.config/thermite/runner'`));
});

test("compute-ssh scrubs full error output BEFORE slicing (straddling byte 200/240) and scrubs details", async () => {
  const secretTok = "join-SUPERSCRUB-straddle-9988";
  const prefix = secretTok.slice(0, 12);
  let mode: "wall-fail" | "exit-fail" | "bad-json" | "throw-details" = "wall-fail";
  const { compute } = await loadSshPlugin({
    targets: [ALPHA_TARGET],
    exec: async (req) => {
      const cmd = req.args.at(-1) ?? "";
      if (cmd === "node -v && thermite --version")
        return { exitCode: 0, stdout: "v22\n", stderr: "" };
      if (mode === "wall-fail") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            machineId: "mach-bad-wall",
            wallProof: { passed: false, detail: `blocked with token ${secretTok}` },
          }),
          stderr: "",
        };
      }
      if (mode === "exit-fail") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `${"x".repeat(228)}${secretTok} ${encodeURIComponent(secretTok)}`,
        };
      }
      if (mode === "bad-json") {
        return {
          exitCode: 0,
          stdout: `${"y".repeat(188)}${secretTok}`,
          stderr: "",
        };
      }
      throw new ThermiteError("INTERNAL", `boom ${secretTok}`, { raw: `detail ${secretTok}` });
    },
  });

  const inst = await compute.provision({ targetId: "gpu-alpha" });

  mode = "wall-fail";
  await assert.rejects(
    () => compute.enroll(inst.instanceId, secretTok, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.code, "FORBIDDEN");
      assert.equal(err.message.includes(prefix), false);
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );

  mode = "exit-fail";
  await assert.rejects(
    () => compute.enroll(inst.instanceId, secretTok, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.code, "INTERNAL");
      assert.equal(err.message.includes(prefix), false, "must scrub before slicing at 240");
      assert.equal(err.message.includes(encodeURIComponent(secretTok)), false);
      return true;
    },
  );

  mode = "bad-json";
  await assert.rejects(
    () => compute.enroll(inst.instanceId, secretTok, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.code, "INTERNAL");
      assert.equal(err.message.includes(prefix), false, "must scrub before slicing at 200");
      return true;
    },
  );

  mode = "throw-details";
  await assert.rejects(
    () => compute.enroll(inst.instanceId, secretTok, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.message.includes(prefix), false);
      assert.equal(JSON.stringify(err.details).includes(prefix), false);
      return true;
    },
  );
});

test("compute-ssh rejects strictHostKeyChecking='no', leading-dash injection, bad timeouts, and remote cleartext http://", async () => {
  const badTargets: Record<string, unknown>[] = [
    { id: "bad-host-dash", label: "Dash", host: "-oProxyCommand=id", user: "ops" },
    { id: "bad-host-space", label: "Space", host: "runner.example; id", user: "ops" },
    { id: "bad-user-dash", label: "DashUser", host: "203.0.113.10", user: "-root" },
    { id: "bad-user-shell", label: "ShellUser", host: "203.0.113.10", user: "ops$(id)" },
    { id: "bad-port", label: "Port", host: "203.0.113.10", user: "ops", port: 70000 },
    { id: "bad-idfile", label: "Key", host: "203.0.113.10", user: "ops", identityFile: "-i/etc/x" },
    { id: "bad-trav", label: "Trav", host: "203.0.113.10", user: "ops", runnerDir: "/tmp/../etc" },
    {
      id: "bad-tilde",
      label: "TildeUser",
      host: "203.0.113.10",
      user: "ops",
      runnerDir: "~root/dir",
    },
    {
      id: "bad-strict-no",
      label: "NoHostKey",
      host: "203.0.113.10",
      user: "ops",
      strictHostKeyChecking: "no",
    },
  ];
  for (const bad of badTargets) {
    assert.throws(
      () => createSshComputeDriver({ targets: [bad as unknown as SshTargetConfig] }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `expected VALIDATION_ERROR for ${String(bad.id)}`,
    );
  }

  assert.throws(
    () => createSshComputeDriver({ sshBin: "-oProxyCommand=id" }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => createSshComputeDriver({ commandTimeoutMs: 0 }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => createSshComputeDriver({ commandTimeoutMs: Number.NaN }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  const driver = createSshComputeDriver({
    targets: [BETA_TARGET],
    exec: async () => ({ exitCode: 0, stdout: "v22\n", stderr: "" }),
  });
  const inst = await driver.provision({ targetId: "cpu-beta" });
  for (const badUrl of [
    "file:///etc/passwd",
    "http://control.example:8800",
    "https://control.example?q=1",
    "https://control.example#frag",
    "https://user:secret@control.example",
    "-oProxyCommand=id",
    "https://control.example\nid",
  ]) {
    await assert.rejects(
      () => driver.enroll(inst.instanceId, "tok-valid-001", badUrl),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `expected VALIDATION_ERROR for controlUrl ${badUrl}`,
    );
  }
});
