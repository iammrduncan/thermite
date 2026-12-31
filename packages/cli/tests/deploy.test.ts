import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { detectHostHardware } from "@thermite/runner";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const repoFile = (...parts: string[]) => join(ROOT, ...parts);

type CmdResult = Readonly<{ status: number | null; stdout: string; stderr: string }>;

function runCmd(
  file: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; detached?: boolean },
): Promise<CmdResult> {
  return new Promise((resolvePromise, reject) => {
    const child =
      opts?.stdin !== undefined
        ? spawn(file, [...args], {
            cwd: opts.cwd ?? ROOT,
            env: opts.env ?? process.env,
            detached: opts.detached ?? false,
            stdio: ["pipe", "pipe", "pipe"],
          })
        : spawn(file, [...args], {
            cwd: opts?.cwd ?? ROOT,
            env: opts?.env ?? process.env,
            detached: opts?.detached ?? false,
            stdio: ["ignore", "pipe", "pipe"],
          });
    if (opts?.stdin !== undefined && child.stdin) {
      child.stdin.end(opts.stdin);
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function parseComposeServiceNames(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const names: string[] = [];
  let inServices = false;
  for (const line of lines) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (inServices && /^\S/.test(line) && !line.startsWith("#")) {
      break;
    }
    if (inServices) {
      const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (m?.[1]) names.push(m[1]);
    }
  }
  return names;
}

function extractComposeServiceBlock(yaml: string, name: string): string {
  const lines = yaml.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === `  ${name}:`) {
      start = i;
      break;
    }
  }
  assert.ok(start >= 0, `Missing service block: ${name}`);
  const out = [lines[start] ?? ""];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line) || (/^\S/.test(line) && !line.startsWith("#"))) {
      break;
    }
    out.push(line);
  }
  return out.join("\n");
}

function assertValidPlistXml(xml: string) {
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN"/);
  const body = xml
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const stack: string[] = [];
  for (const m of body.matchAll(/<(\/?)([A-Za-z0-9_:-]+)(?:\s+[^>]*)?(\/?)>/g)) {
    const isClose = m[1] === "/";
    const tag = m[2] ?? "";
    const isSelfClose = m[3] === "/";
    if (isSelfClose) continue;
    if (isClose) {
      assert.equal(stack.pop(), tag, `Mismatched XML closing tag </${tag}>`);
    } else {
      stack.push(tag);
    }
  }
  assert.deepEqual(stack, [], "Unclosed XML tags in launchd plist");
}

test("shell syntax checks and executable permissions on deploy scripts", async () => {
  for (const rel of ["setup.sh", "deploy/thermite", "join.sh"]) {
    const st = await stat(repoFile(rel));
    assert.ok((st.mode & 0o111) !== 0, `${rel} must be executable`);
  }

  const bashSetup = await runCmd("bash", ["-n", repoFile("setup.sh")]);
  assert.equal(bashSetup.status, 0, bashSetup.stderr);

  const bashThermite = await runCmd("bash", ["-n", repoFile("deploy/thermite")]);
  assert.equal(bashThermite.status, 0, bashThermite.stderr);

  const shJoin = await runCmd("sh", ["-n", repoFile("join.sh")]);
  assert.equal(shJoin.status, 0, shJoin.stderr);

  const hasDash = await runCmd("sh", ["-c", "command -v dash >/dev/null 2>&1"]);
  if (hasDash.status === 0) {
    const dashJoin = await runCmd("dash", ["-n", repoFile("join.sh")]);
    assert.equal(dashJoin.status, 0, dashJoin.stderr);
  }
});

test("deploy/compose.yaml has strictly 3 services, pinned digests, loopback binds, and zero socket mounts", async () => {
  const compose = await readFile(repoFile("deploy/compose.yaml"), "utf8");
  const devCompose = await readFile(repoFile("deploy/compose.dev.yaml"), "utf8");

  const services = parseComposeServiceNames(compose);
  assert.deepEqual([...services].sort(), ["control", "db", "nats"]);
  assert.equal(services.length, 3);

  const lineCount = compose.trimEnd().split(/\r?\n/).length;
  assert.ok(
    lineCount >= 50 && lineCount <= 85,
    `Expected concise 3-service compose (~55-75 lines), got ${lineCount}`,
  );

  // Zero host container socket mounts anywhere.
  assert.equal(/docker\.sock|podman\.sock/i.test(compose), false);

  // Exact pinned digests match compose.dev.yaml.
  const natsDigest =
    "docker.io/library/nats:2.15.1-alpine@sha256:7ae34c25dfd6fe2e01c6483eabef20d796690fdcac6c4d94ca780a6cf9877fde";
  const dbDigest =
    "docker.io/pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa";
  assert.ok(devCompose.includes(natsDigest));
  assert.ok(devCompose.includes(dbDigest));

  const controlBlock = extractComposeServiceBlock(compose, "control");
  const natsBlock = extractComposeServiceBlock(compose, "nats");
  const dbBlock = extractComposeServiceBlock(compose, "db");

  assert.match(
    controlBlock,
    /image:\s*\$\{THERMITE_IMAGE:-ghcr\.io\/iammrduncan\/thermite:v1\.0\.0-alpha\.4\}/,
  );
  assert.match(
    controlBlock,
    /"\$\{THERMITE_CONTROL_BIND:-127\.0\.0\.1\}:\$\{THERMITE_PORT:-8800\}:8800"/,
  );
  assert.ok(controlBlock.includes("/etc/thermite/secret.key:/etc/thermite/secret.key:ro"));
  assert.ok(controlBlock.includes("/var/lib/thermite/data:/var/lib/thermite/data"));
  assert.ok(controlBlock.includes("/var/lib/thermite/nats:/var/lib/thermite/nats"));
  assert.ok(
    controlBlock.includes("/var/lib/thermite/control/requests:/var/lib/thermite/control/requests"),
  );
  assert.ok(controlBlock.includes("THERMITE_DATABASE_URL:"));
  assert.ok(controlBlock.includes("THERMITE_NATS_URL: nats://nats:4222"));
  assert.ok(controlBlock.includes("THERMITE_NATS_WS_URL: ws://nats:9222"));
  assert.ok(controlBlock.includes("THERMITE_NATS_CONFIG_PATH: /var/lib/thermite/nats/users.conf"));
  assert.ok(controlBlock.includes('THERMITE_NATS_OMIT_JETSTREAM: "1"'));
  assert.ok(controlBlock.includes("THERMITE_SECRET_KEY_PATH: /etc/thermite/secret.key"));
  assert.ok(controlBlock.includes("THERMITE_DATA_DIR: /var/lib/thermite/data"));
  assert.equal(
    /\$\{[A-Za-z0-9_]+:-\}/.test(compose),
    false,
    `compose.yaml must not use empty-default \${VAR:-} syntax which podman-compose 1.3.0 passes literally`,
  );
  assert.match(controlBlock, /THERMITE_PUBLIC_URL:\s*"\$\{THERMITE_PUBLIC_URL\}"/);
  assert.ok(controlBlock.includes("THERMITE_PLUGINS_DIR: /app/plugins"));
  assert.match(
    controlBlock,
    /THERMITE_ENABLE_PLUGINS:\s*\$\{THERMITE_ENABLE_PLUGINS:-p2p-webrtc,net-wireguard\}/,
  );
  assert.ok(controlBlock.includes("http://127.0.0.1:8800/v1/health"));

  assert.ok(natsBlock.includes(natsDigest));
  assert.match(natsBlock, /"\$\{THERMITE_NATS_BIND:-127\.0\.0\.1:4222\}:4222"/);
  assert.ok(natsBlock.includes("./nats.conf:/etc/nats/nats.conf:ro"));
  assert.ok(natsBlock.includes("/var/lib/thermite/nats:/etc/nats/dynamic:ro"));
  assert.ok(natsBlock.includes("http://127.0.0.1:8222/healthz?js-enabled-only=true"));

  assert.ok(dbBlock.includes(dbDigest));
  assert.equal(/^\s+ports:/m.test(dbBlock), false, "db must not publish host ports");
  assert.match(dbBlock, /POSTGRES_PASSWORD:\s*\$\{THERMITE_PG_PASSWORD:\?required\}/);
  assert.ok(dbBlock.includes("pg_isready"));
});

test("deploy/compose.yaml avoids podman-compose 1.3.0 self-referencing environment interpolation bug (#1105)", async () => {
  const compose = await readFile(repoFile("deploy/compose.yaml"), "utf8");
  const setupSh = await readFile(repoFile("setup.sh"), "utf8");

  // Extract every VAR written to /opt/thermite/.env by setup.sh write_stack_env_file().
  const writtenEnvVars = new Set<string>();
  for (const m of setupSh.matchAll(/printf\s+'([A-Z0-9_]+)=/g)) {
    if (m[1]) writtenEnvVars.add(m[1]);
  }

  // podman-compose 1.3.0 rec_subs() copies service environment mappings into subs_dict BEFORE
  // substituting them. Any self-referencing `KEY: "${KEY:-default}"` where KEY is absent from
  // .env leaves literal "${KEY:-default}" in BOTH environment AND every other field (e.g. ports)
  // on the same service — breaking `podman run -p ...` silently under `up -d`.
  for (const svc of parseComposeServiceNames(compose)) {
    const block = extractComposeServiceBlock(compose, svc);
    const lines = block.split(/\r?\n/);
    const envLines: string[] = [];
    const nonEnvLines: string[] = [];
    let inEnv = false;
    for (const line of lines) {
      if (/^\s{4}environment:\s*$/.test(line)) {
        inEnv = true;
        continue;
      }
      if (inEnv && /^\s{4}[a-z0-9_-]+:/i.test(line)) {
        inEnv = false;
      }
      if (inEnv) envLines.push(line);
      else nonEnvLines.push(line);
    }
    const nonEnvText = nonEnvLines.join("\n");
    for (const envLine of envLines) {
      const entry = /^\s{6}([A-Z0-9_]+):\s*(.+)$/.exec(envLine);
      if (!entry?.[1] || !entry[2]) continue;
      const [, key, rawVal] = entry;
      const selfRefRe = new RegExp(`\\$\\{${key}(?::[-?][^}]*|[-?][^}]*)?\\}`);
      if (!selfRefRe.test(rawVal)) continue;

      assert.equal(
        selfRefRe.test(nonEnvText),
        false,
        `service "${svc}" environment key ${key} self-references \${${key}...} AND is referenced outside environment (e.g. ports); podman-compose 1.3.0 poisons subs_dict and breaks container creation`,
      );
      assert.ok(
        writtenEnvVars.has(key),
        `service "${svc}" environment key ${key} self-references \${${key}...} without being written by setup.sh write_stack_env_file(); podman-compose 1.3.0 passes it literally when unset`,
      );
    }
  }
});

test("Dockerfile, nats.conf, systemd units, launchd plist, setup.sh layout, and agent-setup.txt are well-formed", async () => {
  const dockerfile = await readFile(repoFile("deploy/Dockerfile"), "utf8");
  assert.ok(
    (dockerfile.match(/^FROM\s+node:22/gm) ?? []).length >= 2,
    "Dockerfile must be multi-stage Node 22",
  );
  assert.ok(dockerfile.includes("npm ci"));
  assert.ok(dockerfile.includes("npm run build:ui"));
  assert.match(dockerfile, /^COPY\s+plugins\s+\.\/plugins$/m);
  assert.match(dockerfile, /^COPY\s+--from=builder\s+\/app\/plugins\s+\.\/plugins$/m);
  assert.match(dockerfile, /^COPY\s+examples\s+\.\/examples$/m);
  assert.match(dockerfile, /^COPY\s+--from=builder\s+\/app\/examples\s+\.\/examples$/m);
  assert.match(dockerfile, /^COPY\s+--from=builder\s+\/app\/releases\.json\s+\.\/releases\.json$/m);
  assert.match(
    dockerfile,
    /^COPY\s+--from=builder\s+\/app\/docs\/manifest\.json\s+\.\/docs\/manifest\.json$/m,
  );
  assert.equal(
    /^COPY\s+packages\s+\.\/packages$/m.test(dockerfile),
    false,
    "Dockerfile must copy explicit runtime packages, never broad packages/ (would leak packages/website)",
  );
  assert.equal(
    dockerfile.includes("packages/website"),
    false,
    "Dockerfile must never reference or copy packages/website",
  );
  const dockerignore = await readFile(repoFile(".dockerignore"), "utf8");
  for (const excluded of [
    "packages/website",
    "docs/_site",
    "docs/assets/*",
    "docs/plan/v1/mockups",
    "docs/plan/v1/phases",
    "packages/ui/dist",
  ]) {
    assert.ok(
      dockerignore.split(/\r?\n/).some((line) => line.trim() === excluded),
      `.dockerignore must exclude ${excluded}`,
    );
  }
  assert.ok(dockerfile.includes("THERMITE_PLUGINS_DIR=/app/plugins"));
  assert.match(
    dockerfile,
    /\bgit\b[\s\S]*\bca-certificates\b[\s\S]*\bcurl\b[\s\S]*\bopenssh-client\b/,
  );
  assert.match(dockerfile, /^USER\s+thermite$/m);
  assert.match(dockerfile, /^EXPOSE\s+8800$/m);
  assert.ok(dockerfile.includes("http://127.0.0.1:8800/v1/health"));
  assert.ok(dockerfile.includes("packages/control/src/bin.ts"));

  const natsConf = await readFile(repoFile("deploy/nats.conf"), "utf8");
  assert.match(natsConf, /^port:\s*4222$/m);
  assert.match(natsConf, /^http_port:\s*8222$/m);
  assert.match(natsConf, /jetstream\s*\{[\s\S]*store_dir:\s*\/data[\s\S]*\}/);
  assert.match(natsConf, /websocket\s*\{[\s\S]*port:\s*9222[\s\S]*no_tls:\s*true[\s\S]*\}/);
  assert.match(natsConf, /^include\s+\.\/dynamic\/users\.conf$/m);
  assert.equal(
    /^include\s+\//m.test(natsConf),
    false,
    "NATS resolves include paths relative to nats.conf; leading '/' breaks startup",
  );

  const thermiteSvc = await readFile(repoFile("deploy/systemd/thermite.service"), "utf8");
  assert.ok(thermiteSvc.includes("RemainAfterExit=yes"));
  assert.ok(thermiteSvc.includes("ExecStart=/usr/local/bin/thermite up"));
  assert.ok(thermiteSvc.includes("ExecStop=/usr/local/bin/thermite down"));

  const controlPath = await readFile(repoFile("deploy/systemd/thermite-control.path"), "utf8");
  assert.ok(controlPath.includes("PathExistsGlob=/var/lib/thermite/control/requests/*.json"));
  assert.ok(controlPath.includes("Unit=thermite-control.service"));

  const controlSvc = await readFile(repoFile("deploy/systemd/thermite-control.service"), "utf8");
  assert.ok(controlSvc.includes("Type=oneshot"));
  assert.ok(controlSvc.includes("ExecStart=/usr/local/bin/thermite apply"));
  assert.ok(controlSvc.includes("UMask=0077"));
  assert.ok(controlSvc.includes("PrivateTmp=yes"));
  assert.ok(controlSvc.includes("InaccessiblePaths=/home /root"));
  assert.ok(controlSvc.includes("ProtectKernelTunables=yes"));
  assert.ok(controlSvc.includes("ProtectKernelModules=yes"));
  assert.ok(controlSvc.includes("RestrictRealtime=yes"));
  assert.ok(controlSvc.includes("LockPersonality=yes"));
  assert.ok(controlSvc.includes("ProtectSystem=strict"));
  assert.equal(/NoNewPrivileges=yes/.test(controlSvc), false);
  assert.equal(/ProtectHome=yes/.test(controlSvc), false);
  assert.equal(/ProtectControlGroups=yes/.test(controlSvc), false);
  for (const rwPath of [
    "-/run/libpod",
    "-/run/containers",
    "-/run/crun",
    "-/run/netns",
    "-/run/podman",
    "-/var/lib/docker",
    "-/run/docker.sock",
    "-/var/lib/thermite-runner",
    "-/run/user",
  ]) {
    assert.ok(controlSvc.includes(rwPath), `Missing Podman/Docker ReadWritePath ${rwPath}`);
  }

  const runnerSvc = await readFile(repoFile("deploy/systemd/thermite-runner.service"), "utf8");
  assert.match(
    runnerSvc,
    /\[Unit\][\s\S]*^ConditionPathExists=\/var\/lib\/thermite-runner\/runner\.json$/m,
    "thermite-runner.service must gate startup on ConditionPathExists=/var/lib/thermite-runner/runner.json under [Unit]",
  );
  assert.match(runnerSvc, /^User=thermite-runner$/m);
  assert.match(runnerSvc, /^Group=thermite-runner$/m);
  assert.match(runnerSvc, /^WorkingDirectory=\/var\/lib\/thermite-runner$/m);
  assert.ok(
    runnerSvc.includes(
      'Environment="PATH=/opt/thermite/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
    ),
  );
  assert.ok(
    runnerSvc.includes('Environment="THERMITE_RUNNER_CONFIG_DIR=/var/lib/thermite-runner"'),
  );
  assert.ok(runnerSvc.includes("EnvironmentFile=-/etc/thermite/runner.env"));
  assert.equal(
    runnerSvc.includes("/etc/thermite/thermite.env"),
    false,
    "thermite-runner.service must never source Control's /etc/thermite/thermite.env",
  );
  assert.ok(runnerSvc.includes("ExecStart=/usr/local/bin/thermite runner"));
  assert.ok(runnerSvc.includes("KillMode=control-group"));
  assert.ok(runnerSvc.includes("NoNewPrivileges=yes"));
  assert.ok(runnerSvc.includes("Restart=always"));

  const deployThermite = await readFile(repoFile("deploy/thermite"), "utf8");
  assert.match(deployThermite, /if \[\[ -x "\$\{THERMITE_HOME\}\/node\/bin\/node" \]\]; then/);
  assert.match(deployThermite, /PATH="\$\{THERMITE_HOME\}\/node\/bin:\$\{PATH\}"/);
  assert.match(
    deployThermite,
    /cmd_logs\(\)\s*\{[\s\S]*query\|facets\|context\|tail[\s\S]*cmd_passthrough logs "\$@"/,
    "deploy/thermite must forward CLI logs subcommands (query/facets/context/tail) to Node CLI",
  );

  const plist = await readFile(repoFile("deploy/launchd/com.usethermite.runner.plist"), "utf8");
  assertValidPlistXml(plist);
  assert.ok(plist.includes("<string>com.usethermite.runner</string>"));
  assert.ok(plist.includes("<string>/usr/local/bin/thermite</string>"));
  assert.ok(plist.includes("<string>runner</string>"));
  assert.ok(plist.includes("<key>THERMITE_RUNNER_CONFIG_DIR</key>"));
  assert.ok(plist.includes("<string>/var/lib/thermite/runner</string>"));

  // setup.sh security invariants: no comment-only NATS placeholder, root-owned receipts/processed,
  // official SHA-256-verified Node 22 + app bundle install, and tmp cleanup on curl failure.
  const setupSh = await readFile(repoFile("setup.sh"), "utf8");
  assert.equal(setupSh.includes("Populated automatically on boot"), false);
  assert.match(setupSh, /chmod 0755 "\$\{THERMITE_DATA\}\/nats"/);
  assert.match(setupSh, /chown root:thermite "\$\{THERMITE_DATA\}\/control"/);
  assert.match(setupSh, /chmod 0750 "\$\{THERMITE_DATA\}\/control"/);
  assert.match(setupSh, /chown thermite:thermite "\$\{THERMITE_DATA\}\/control\/requests"/);
  assert.match(setupSh, /chmod 0770 "\$\{THERMITE_DATA\}\/control\/requests"/);
  assert.match(
    setupSh,
    /chown root:root "\$\{THERMITE_DATA\}\/control\/processed" "\$\{THERMITE_DATA\}\/control\/receipts"/,
  );
  assert.ok(setupSh.includes("install_app_bundle"));
  assert.ok(setupSh.includes("ensure_node"));
  assert.equal(
    /(?:apt-get|dnf|zypper|pacman)[^\n]*\bnodejs\b/.test(setupSh),
    false,
    "setup.sh must not install distro nodejs packages (installs official Node 22 binary instead)",
  );
  assert.match(setupSh, /THERMITE_NODE_VERSION="\$\{THERMITE_NODE_VERSION:-22\.23\.4\}"/);
  assert.match(
    setupSh,
    /THERMITE_NODE_DIST_URL="\$\{THERMITE_NODE_DIST_URL:-https:\/\/nodejs\.org\/dist\}"/,
  );
  assert.ok(setupSh.includes("SHASUMS256.txt"));
  assert.ok(setupSh.includes(".tar.gz"));
  assert.match(setupSh, /if \[\[ -x "\$\{THERMITE_HOME\}\/node\/bin\/node" \]\]; then/);
  assert.ok(setupSh.includes("build_local_image_if_needed"));
  assert.ok(setupSh.includes("podman build --format docker"));
  assert.ok(setupSh.includes("journalctl -u thermite.service"));
  assert.ok(setupSh.includes("Starting Thermite stack"));
  assert.match(
    setupSh,
    /if \[\[ "\$was_active" -eq 0 \]\]; then[\s\S]*?"\$THERMITE_BIN_LINK" down(?![^\n]*-v\b)/,
    "setup.sh must clear stale containers without -v when thermite.service is not active",
  );
  assert.ok(setupSh.includes("Restarting Thermite stack with rebuilt Control image..."));
  assert.ok(setupSh.includes("systemctl restart thermite.service"));
  assert.ok(setupSh.includes('"$THERMITE_BIN_LINK" logs --tail 40 control'));
  assert.ok(setupSh.includes('rm -f -- "$tmp"'));
  assert.equal(
    setupSh.includes("--workspaces=false"),
    false,
    "setup.sh must not use --workspaces=false with npm ci (breaks @thermite/* workspace links)",
  );
  assert.ok(setupSh.includes("npm ci --omit=dev"));
  assert.ok(
    setupSh.includes("plugins/*/plugin.json"),
    "setup.sh must bundle all runner-capable plugins (including artifact and device plugins) from source checkouts",
  );

  // join.sh macOS default config dir aligns with launchd plist (/var/lib/thermite/runner),
  // includes official Node 22 SHA-256 bootstrap, workspace manifests, net-wireguard, and wrapper PATH.
  const joinSh = await readFile(repoFile("join.sh"), "utf8");
  assert.equal(joinSh.includes("$HOME/.config/thermite/runner"), false);
  assert.ok(joinSh.includes("THERMITE_RUNNER_CONFIG_DIR:-/var/lib/thermite/runner"));
  assert.match(joinSh, /THERMITE_NODE_VERSION="\$\{THERMITE_NODE_VERSION:-22\.23\.4\}"/);
  assert.match(
    joinSh,
    /THERMITE_NODE_DIST_URL="\$\{THERMITE_NODE_DIST_URL:-https:\/\/nodejs\.org\/dist\}"/,
  );
  assert.ok(joinSh.includes("install_official_node22"));
  assert.ok(joinSh.includes("SHASUMS256.txt"));
  assert.ok(joinSh.includes("plugins/*/plugin.json"));
  assert.ok(joinSh.includes("packages/*/package.json"));
  assert.ok(joinSh.includes("/opt/thermite/node/bin"));
  assert.ok(joinSh.includes("install_runner_wrapper"));
  assert.ok(joinSh.includes("sudo ln -sf"));

  const agentDoc = await readFile(repoFile("agent-setup.txt"), "utf8");
  assert.ok(agentDoc.includes("setup.sh"));
  assert.ok(agentDoc.includes("join.sh"));
  assert.ok(agentDoc.includes("/v1/health"));
  assert.ok(agentDoc.includes("thermite join"));
  assert.ok(agentDoc.includes("matmul-cpu"));
});

test("setup.sh and join.sh handle --help, --dry-run, input validation, --wall forwarding, and non-destructive preflight", async () => {
  const setupHelp = await runCmd("bash", [repoFile("setup.sh"), "--dry-run", "--help"]);
  assert.equal(setupHelp.status, 0, setupHelp.stderr);
  assert.ok(setupHelp.stdout.includes("--dry-run"));
  assert.ok(setupHelp.stdout.includes("--check-only"));
  assert.ok(setupHelp.stdout.includes("-y, --yes"));
  assert.ok(setupHelp.stdout.includes("--port"));
  assert.ok(setupHelp.stdout.includes("--engine"));
  assert.ok(setupHelp.stdout.includes("--no-runner"));

  const setupDry = await runCmd("bash", [
    repoFile("setup.sh"),
    "--dry-run",
    "--port",
    "8899",
    "--no-runner",
    "v1.0.1",
  ]);
  assert.equal(setupDry.status, 0, setupDry.stderr);
  assert.ok(setupDry.stdout.includes("Dry-run plan"));
  assert.ok(setupDry.stdout.includes("http://127.0.0.1:8899"));
  assert.ok(setupDry.stdout.includes("v1.0.1"));
  assert.ok(setupDry.stdout.includes("/opt/thermite/app"));
  assert.equal(setupDry.stdout.includes("build locally"), false);

  const setupLocalDry = await runCmd("bash", [repoFile("setup.sh"), "--dry-run"], {
    env: { ...process.env, THERMITE_SOURCE_DIR: ROOT },
  });
  assert.equal(setupLocalDry.status, 0, setupLocalDry.stderr);
  assert.ok(
    setupLocalDry.stdout.includes(`(build locally from ${ROOT}/deploy/Dockerfile)`),
    "THERMITE_SOURCE_DIR with deploy/Dockerfile must plan a local Control image build",
  );

  const setupLocalOptOut = await runCmd("bash", [repoFile("setup.sh"), "--dry-run"], {
    env: { ...process.env, THERMITE_SOURCE_DIR: ROOT, THERMITE_BUILD_LOCAL: "0" },
  });
  assert.equal(setupLocalOptOut.status, 0, setupLocalOptOut.stderr);
  assert.equal(setupLocalOptOut.stdout.includes("build locally"), false);

  const setupBuildFlagDry = await runCmd("bash", [repoFile("setup.sh"), "--dry-run"], {
    env: { ...process.env, THERMITE_BUILD_LOCAL: "1" },
  });
  assert.equal(setupBuildFlagDry.status, 0, setupBuildFlagDry.stderr);
  assert.ok(setupBuildFlagDry.stdout.includes(`(build locally from ${ROOT}/deploy/Dockerfile)`));

  const setupBadPort = await runCmd("bash", [repoFile("setup.sh"), "--port", "70000", "--dry-run"]);
  assert.notEqual(setupBadPort.status, 0);

  const setupInstallUrlDry = await runCmd("bash", [
    repoFile("setup.sh"),
    "--install-url",
    "https://raw.githubusercontent.com/iammrduncan/thermite/v1",
    "--dry-run",
  ]);
  assert.equal(setupInstallUrlDry.status, 0, setupInstallUrlDry.stderr);

  const setupBadInstallUrl = await runCmd("bash", [
    repoFile("setup.sh"),
    "--install-url",
    "https://example.com;whoami",
    "--dry-run",
  ]);
  assert.notEqual(setupBadInstallUrl.status, 0);

  const joinHelp = await runCmd("sh", [repoFile("join.sh"), "--help"]);
  assert.equal(joinHelp.status, 0, joinHelp.stderr);
  assert.ok(joinHelp.stdout.includes("--token"));
  assert.ok(joinHelp.stdout.includes("--wall"));
  assert.ok(joinHelp.stdout.includes("--dry-run"));
  assert.ok(joinHelp.stdout.includes("-y, --yes"));

  const joinDryNoName = await runCmd("sh", [
    repoFile("join.sh"),
    "http://127.0.0.1:8800",
    "--token",
    "thm_join_dryrun_example",
    "--dry-run",
  ]);
  assert.equal(joinDryNoName.status, 0, joinDryNoName.stderr);
  assert.ok(joinDryNoName.stdout.includes("thermite join http://127.0.0.1:8800"));
  assert.ok(joinDryNoName.stdout.includes("--wall "));

  const joinDry = await runCmd("sh", [
    repoFile("join.sh"),
    "http://127.0.0.1:8800",
    "--token",
    "thm_join_dryrun_example",
    "--name",
    "lab-box",
    "--wall",
    "host",
    "--dry-run",
  ]);
  assert.equal(joinDry.status, 0, joinDry.stderr);
  assert.ok(joinDry.stdout.includes("POST http://127.0.0.1:8800/v1/machines/preflight"));
  assert.ok(joinDry.stdout.includes("thermite join http://127.0.0.1:8800"));
  assert.ok(joinDry.stdout.includes("--wall host"));
  assert.ok(joinDry.stdout.includes("--name lab-box"));

  const joinBadUrl = await runCmd("sh", [
    repoFile("join.sh"),
    "ftp://example.com",
    "--token",
    "thm_join_bad",
    "--dry-run",
  ]);
  assert.notEqual(joinBadUrl.status, 0);

  const joinBadWall = await runCmd("sh", [
    repoFile("join.sh"),
    "http://127.0.0.1:8800",
    "--token",
    "thm_join_bad",
    "--wall",
    "invalid",
    "--dry-run",
  ]);
  assert.notEqual(joinBadWall.status, 0);

  // Verify join.sh runs non-destructive preflight BEFORE calling thermite join and forwards --wall.
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-test-"));
  let preflightOk = false;
  let preflightCalls = 0;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      preflightCalls += 1;
      res.writeHead(preflightOk ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(preflightOk ? { valid: true } : { valid: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    const joinLog = join(dir, "join.log");
    const fakeCli = join(dir, "fake-thermite");
    await writeFile(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${joinLog}"\nexit 0\n`, "utf8");
    await chmod(fakeCli, 0o755);

    const env = { ...process.env, THERMITE_BIN: fakeCli };
    const rej = await runCmd(
      "sh",
      [repoFile("join.sh"), url, "--token", "thm_join_invalid", "--config-dir", join(dir, "cfg")],
      { env },
    );
    assert.notEqual(rej.status, 0);
    assert.equal(preflightCalls, 1);
    assert.equal(existsSync(joinLog), false, "thermite join must not run when preflight fails");

    preflightOk = true;
    const ok = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        url,
        "--token",
        "thm_join_valid",
        "--name",
        "workstation",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "cfg"),
        "--yes",
      ],
      { env },
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(preflightCalls, 2);
    const logged = await readFile(joinLog, "utf8");
    assert.ok(logged.includes(`join ${url} --token thm_join_valid --wall host`));
    assert.ok(logged.includes("--name workstation"));

    // Verify standalone runner bundle + executable wrapper + /usr/local/bin/thermite symlink (#341 #1).
    const mockSrc = join(dir, "mock-src");
    const appDir = join(dir, "standalone-app");
    const binDir = join(dir, "local-bin");
    const binLink = join(binDir, "thermite");
    const wrapLog = join(dir, "wrap.log");
    await mkdir(join(mockSrc, "packages", "core"), { recursive: true });
    await mkdir(join(mockSrc, "packages", "runner"), { recursive: true });
    await mkdir(join(mockSrc, "packages", "cli", "src"), { recursive: true });
    await mkdir(join(mockSrc, "plugins", "p2p-webrtc", "src"), { recursive: true });
    await mkdir(join(mockSrc, "node_modules"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(join(mockSrc, "package.json"), '{"name":"thermite","type":"module"}\n', "utf8");
    await writeFile(join(mockSrc, "package-lock.json"), "{}\n", "utf8");
    await writeFile(
      join(mockSrc, "plugins", "p2p-webrtc", "plugin.json"),
      '{"name":"p2p-webrtc","extensions":{"com.usethermite":{"runner":"./src/runner-adapter.ts"}}}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrc, "plugins", "p2p-webrtc", "src", "runner-adapter.ts"),
      "export const ok = true;\n",
      "utf8",
    );
    await writeFile(
      join(mockSrc, "packages", "cli", "src", "bin.ts"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(wrapLog)}, process.argv.slice(2).join(" ") + "\\n");\n`,
      "utf8",
    );

    const standalone = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        url,
        "--token",
        "thm_join_standalone",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "standalone-cfg"),
        "--yes",
      ],
      {
        env: {
          ...process.env,
          THERMITE_BIN: "",
          THERMITE_SOURCE_DIR: mockSrc,
          THERMITE_RUNNER_APP_DIR: appDir,
          THERMITE_BIN_LINK: binLink,
        },
      },
    );
    assert.equal(standalone.status, 0, standalone.stderr);
    const wrapperPath = join(appDir, "bin", "thermite");
    assert.equal((await stat(wrapperPath)).mode & 0o777, 0o755);
    assert.equal((await lstat(binLink)).isSymbolicLink(), true);
    assert.equal(
      existsSync(join(appDir, "plugins", "p2p-webrtc", "src", "runner-adapter.ts")),
      true,
      "H9: local source bootstrap must copy plugins/p2p-webrtc when present",
    );
    const wrapLogged = await readFile(wrapLog, "utf8");
    assert.ok(wrapLogged.includes(`join ${url} --token thm_join_standalone --wall host`));

    // Executing via the symlink (as systemd/launchd ExecStart=/usr/local/bin/thermite runner does) works!
    const runViaLink = await runCmd(binLink, ["runner"]);
    assert.equal(runViaLink.status, 0, runViaLink.stderr);
    assert.ok((await readFile(wrapLog, "utf8")).includes("runner\n"));

    // Verify join.sh --pair / THERMITE_PAIR_TOKEN dry-run, validation, preflight skip, and flag forwarding.
    const pairDry = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_test",
      "--dry-run",
    ]);
    assert.equal(pairDry.status, 0, pairDry.stderr);
    assert.ok(pairDry.stdout.includes("thermite join --pair <redacted>"));
    assert.ok(pairDry.stdout.includes("skipped (auto-negotiated via --pair)"));
    assert.equal(pairDry.stdout.includes("thm_pair_v1_test"), false);

    const pairFullDry = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair=thm_pair_v1_eq_secret",
      "--via",
      "webrtc",
      "--signal-url=wss://signal.example/signal",
      "--turn",
      "turns://user:pass@turn.example:5349",
      "--tailscale-auth-key-file",
      "/etc/thermite/ts.key",
      "--name",
      "nat-box",
      "--wall",
      "host",
      "--dry-run",
    ]);
    assert.equal(pairFullDry.status, 0, pairFullDry.stderr);
    assert.ok(pairFullDry.stdout.includes("thermite join --pair <redacted>"));
    assert.ok(pairFullDry.stdout.includes("--via webrtc"));
    assert.ok(pairFullDry.stdout.includes("--signal-url wss://signal.example/signal"));
    assert.ok(pairFullDry.stdout.includes("--turn <redacted>"));
    assert.ok(pairFullDry.stdout.includes("--tailscale-auth-key-file /etc/thermite/ts.key"));
    assert.equal(pairFullDry.stdout.includes("thm_pair_v1_eq_secret"), false);
    assert.equal(pairFullDry.stdout.includes("user:pass"), false);

    const pairEnvDry = await runCmd("sh", [repoFile("join.sh"), "--dry-run"], {
      env: { ...process.env, THERMITE_PAIR_TOKEN: "thm_pair_v1_env_secret" },
    });
    assert.equal(pairEnvDry.status, 0, pairEnvDry.stderr);
    assert.ok(pairEnvDry.stdout.includes("thermite join --pair <redacted>"));
    assert.equal(pairEnvDry.stdout.includes("thm_pair_v1_env_secret"), false);

    const pairBadChar = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_bad;id",
      "--dry-run",
    ]);
    assert.notEqual(pairBadChar.status, 0);

    const pairBadVia = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_test",
      "--via",
      "invalid",
      "--dry-run",
    ]);
    assert.notEqual(pairBadVia.status, 0);

    // L4: --signal-url must start with ws:// or wss://, and --turn must start with turn: or turns:.
    const pairBadSignal = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_test",
      "--signal-url",
      "http://signal.example/signal",
      "--dry-run",
    ]);
    assert.notEqual(pairBadSignal.status, 0);

    const pairBadTurn = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_test",
      "--turn",
      "https://user:secret_turn_leak@turn.example:5349",
      "--dry-run",
    ]);
    assert.notEqual(pairBadTurn.status, 0);
    assert.equal(pairBadTurn.stderr.includes("secret_turn_leak"), false);

    const pairWsTurnDry = await runCmd("sh", [
      repoFile("join.sh"),
      "--pair",
      "thm_pair_v1_test",
      "--signal-url",
      "ws://127.0.0.1:8787/signal",
      "--turn",
      "turn:turn.example:3478",
      "--dry-run",
    ]);
    assert.equal(pairWsTurnDry.status, 0, pairWsTurnDry.stderr);

    // Live --pair delegates directly to `thermite join --pair ...` without HTTP /v1/health preflight.
    const callsBeforePair = preflightCalls;
    const pairLive = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_live",
        "--via",
        "webrtc",
        "--signal-url",
        "wss://signal.example/signal",
        "--turn",
        "turns://turn.example:5349",
        "--tailscale-auth-key-file",
        "/etc/thermite/ts.key",
        "--name",
        "nat-runner",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "pair-cfg"),
        "--yes",
      ],
      { env },
    );
    assert.equal(pairLive.status, 0, pairLive.stderr);
    assert.equal(preflightCalls, callsBeforePair, "--pair must skip direct HTTP preflight");
    const pairLogged = await readFile(joinLog, "utf8");
    assert.ok(
      pairLogged.includes(
        `join --pair thm_pair_v1_live --wall host --config-dir ${join(dir, "pair-cfg")} --via webrtc --signal-url wss://signal.example/signal --turn turns://turn.example:5349 --tailscale-auth-key-file /etc/thermite/ts.key --name nat-runner`,
      ),
    );
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy/thermite E2E: NATS auth bootstrap, backup/restore flags, status --json, rollback, symlink-safe apply, uninstall guards, and rotate-key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-deploy-e2e-"));
  const homeDir = join(dir, "thermite-home");
  const dataDir = join(dir, "thermite-data");
  const etcDir = join(dir, "thermite-etc");
  const dockerLog = join(dir, "docker.log");
  const dockerCwdLog = join(dir, "docker-cwd.log");
  const restoredSql = join(dir, "restored.sql");
  const fakeDocker = join(dir, "docker");

  await mkdir(homeDir, { recursive: true });
  await mkdir(join(dataDir, "control", "requests"), { recursive: true });
  await mkdir(join(dataDir, "control", "receipts"), { recursive: true });
  await mkdir(etcDir, { recursive: true });

  const envFile = join(homeDir, ".env");
  const secretKeyPath = join(etcDir, "secret.key");
  const originalSecret = "a".repeat(64);
  await writeFile(join(homeDir, "compose.yaml"), "name: thermite\nservices: {}\n", "utf8");
  await writeFile(
    envFile,
    "THERMITE_IMAGE=ghcr.io/iammrduncan/thermite:v1.0.0\nTHERMITE_PORT=8800\n",
    "utf8",
  );
  await writeFile(secretKeyPath, originalSecret, { mode: 0o400 });

  const dumpContent =
    "-- thermite test dump\nCREATE TABLE demo(id INT);\nINSERT INTO demo VALUES (1);\n";
  await writeFile(
    fakeDocker,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${dockerLog}"
if [[ "\${1:-}" == "compose" ]]; then
  printf '%s\\n' "$(pwd)" >> "${dockerCwdLog}"
fi
if [[ "$*" == *"--init-nats-config"* ]]; then
  if [[ -n "\${FAKE_BROKEN_NATS_INIT:-}" ]]; then
    exit 0
  fi
  mkdir -p "${dataDir}/nats"
  cat > "${dataDir}/nats/users.conf" <<'CONF'
system_account: SYS
accounts {
  THERMITE { jetstream: enabled }
  SYS {}
}
CONF
  chmod 0644 "${dataDir}/nats/users.conf"
  exit 0
fi
if [[ "$*" == *"/app/packages/cli/src/bin.ts"* ]]; then
  printf '{"ok":true,"forwarded":true}\\n'
  exit 0
fi
if [[ "$*" == *"pg_dump"* ]]; then
  cat <<'SQL'
${dumpContent.trimEnd()}
SQL
  exit 0
fi
if [[ "$*" == *"SELECT COUNT(*) FROM thermite_secrets"* ]]; then
  printf '2\\n'
  exit 0
fi
if [[ "$*" == *"psql"* ]]; then
  cat > "${restoredSql}"
  exit 0
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakeDocker, 0o755);

  let healthStatus = 200;
  const server = createServer((req, res) => {
    if (req.url === "/v1/health") {
      res.writeHead(healthStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: healthStatus === 200 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as AddressInfo).port;
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      THERMITE_HOME: homeDir,
      THERMITE_DATA: dataDir,
      THERMITE_ETC: etcDir,
      THERMITE_COMPOSE_BIN: fakeDocker,
      THERMITE_HEALTH_URL: `http://127.0.0.1:${port}/v1/health`,
      THERMITE_HEALTH_TIMEOUT: "2",
      THERMITE_HEALTH_INTERVAL: "0.05",
      THERMITE_HEALTH_RETRIES: "3",
    };

    const thermite = (args: readonly string[], extraEnv?: NodeJS.ProcessEnv) =>
      runCmd(repoFile("deploy/thermite"), args, { env: { ...baseEnv, ...extraEnv } });

    // 1. CRITICAL #1: `thermite up` refuses symlinked users.conf, fails closed if auth init fails,
    //    and bootstraps authenticated SYS/THERMITE users.conf BEFORE running `compose up -d`.
    await mkdir(join(dataDir, "nats"), { recursive: true });
    await symlink(join(dir, "dangling-target"), join(dataDir, "nats", "users.conf"));
    const upSymlink = await thermite(["up"]);
    assert.notEqual(upSymlink.status, 0);
    assert.match(upSymlink.stderr, /symlink/i);
    await rm(join(dataDir, "nats", "users.conf"));

    // Comment-only users.conf must NOT be accepted; if bootstrap fails to populate auth, `up` fails closed.
    await writeFile(join(dataDir, "nats", "users.conf"), "# placeholder only\n", "utf8");
    await writeFile(dockerLog, "", "utf8");
    const upBroken = await thermite(["up"], { FAKE_BROKEN_NATS_INIT: "1" });
    assert.notEqual(upBroken.status, 0);
    assert.equal((await readFile(dockerLog, "utf8")).includes(" up -d"), false);

    // Real bootstrap populates authenticated users.conf (0644) BEFORE `compose up -d --no-build`.
    // Must use direct container engine `run --rm --network none` (NOT `compose ... run --rm --no-deps`)
    // and execute `compose ... up -d --no-build` from $(dirname "$COMPOSE_FILE").
    await writeFile(dockerLog, "", "utf8");
    await writeFile(dockerCwdLog, "", "utf8");
    const upOk = await thermite(["up"]);
    assert.equal(upOk.status, 0, upOk.stderr);
    const upLogLines = (await readFile(dockerLog, "utf8")).trim().split("\n");
    const initIdx = upLogLines.findIndex((l) => l.includes("--init-nats-config"));
    const upIdx = upLogLines.findIndex((l) => l.includes(" up -d"));
    assert.ok(initIdx >= 0 && upIdx > initIdx, "NATS auth init must run BEFORE compose up -d");
    const initLine = upLogLines[initIdx] ?? "";
    const upLine = upLogLines[upIdx] ?? "";
    assert.match(initLine, /^run --rm --network none --user \d+:\d+ /);
    assert.equal(initLine.includes("compose"), false, "NATS init must not invoke compose");
    assert.equal(initLine.includes("--no-deps"), false, "NATS init must not use compose --no-deps");
    assert.ok(initLine.includes("-e THERMITE_DATA_DIR=/var/lib/thermite/data"));
    assert.ok(initLine.includes("-e THERMITE_NATS_CONFIG_PATH=/var/lib/thermite/nats/users.conf"));
    assert.ok(initLine.includes("-e THERMITE_NATS_OMIT_JETSTREAM=1"));
    assert.ok(initLine.includes(`-v ${dataDir}/data:/var/lib/thermite/data`));
    assert.ok(initLine.includes(`-v ${dataDir}/nats:/var/lib/thermite/nats`));
    assert.ok(initLine.includes("ghcr.io/iammrduncan/thermite:v1.0.0"));
    assert.ok(upLine.startsWith("compose "), "Stack start must invoke compose");
    assert.ok(upLine.includes(" up -d --no-build"), "thermite up must pass --no-build by default");
    const composeCwds = (await readFile(dockerCwdLog, "utf8")).trim().split("\n");
    assert.equal(
      composeCwds[0],
      homeDir,
      'run_compose must execute from $(dirname "$COMPOSE_FILE") so ./nats.conf resolves',
    );
    assert.equal((await stat(join(dataDir, "nats", "users.conf"))).mode & 0o777, 0o644);
    assert.equal((await stat(join(dataDir, "nats"))).mode & 0o777, 0o755);

    // Passing `thermite up --build` omits `--no-build`.
    await writeFile(dockerLog, "", "utf8");
    const upBuild = await thermite(["up", "--build"]);
    assert.equal(upBuild.status, 0, upBuild.stderr);
    const upBuildLog = await readFile(dockerLog, "utf8");
    assert.ok(upBuildLog.includes(" up -d --build"));
    assert.equal(upBuildLog.includes("--no-build"), false);

    // 2. HIGH #4: backup positional + --out / --out=, restore positional + --in / --in=, status --json.
    const sqlOut = join(dir, "manual.sql");
    const bkSql = await thermite(["backup", sqlOut]);
    assert.equal(bkSql.status, 0, bkSql.stderr);
    assert.equal(bkSql.stdout.trim(), sqlOut);
    assert.equal((await stat(sqlOut)).mode & 0o777, 0o600);
    assert.equal(await readFile(sqlOut, "utf8"), dumpContent);

    const outFlagFile = join(dir, "flag-backup.sql");
    const bkFlag = await thermite(["backup", "--out", outFlagFile]);
    assert.equal(bkFlag.status, 0, bkFlag.stderr);
    assert.equal(bkFlag.stdout.trim(), outFlagFile);
    assert.equal((await stat(outFlagFile)).mode & 0o777, 0o600);
    assert.equal(await readFile(outFlagFile, "utf8"), dumpContent);

    const gzOut = join(dir, "manual.sql.gz");
    const bkGz = await thermite(["backup", `--out=${gzOut}`]);
    assert.equal(bkGz.status, 0, bkGz.stderr);
    assert.equal((await stat(gzOut)).mode & 0o777, 0o600);
    assert.equal(gunzipSync(await readFile(gzOut)).toString("utf8"), dumpContent);

    const rstPos = await thermite(["restore", sqlOut]);
    assert.equal(rstPos.status, 0, rstPos.stderr);
    assert.equal(await readFile(restoredSql, "utf8"), dumpContent);

    await writeFile(restoredSql, "", "utf8");
    const rstFlag = await thermite(["restore", "--in", outFlagFile]);
    assert.equal(rstFlag.status, 0, rstFlag.stderr);
    assert.equal(await readFile(restoredSql, "utf8"), dumpContent);

    await writeFile(restoredSql, "", "utf8");
    const rstEq = await thermite(["restore", `--in=${gzOut}`]);
    assert.equal(rstEq.status, 0, rstEq.stderr);
    assert.equal(await readFile(restoredSql, "utf8"), dumpContent);

    assert.notEqual((await thermite(["restore", "--in", join(dir, "missing.sql")])).status, 0);

    // CRITICAL #3 + HIGH #4: status --json and API commands fall back cleanly to Control container CLI
    // when local /opt/thermite/app is absent.
    const stJson = await thermite(["status", "--json"], { THERMITE_DISABLE_CHECKOUT_CLI: "1" });
    assert.equal(stJson.status, 0, stJson.stderr);
    assert.deepEqual(JSON.parse(stJson.stdout), { ok: true, forwarded: true });

    const runsFallback = await thermite(["runs", "list"], { THERMITE_DISABLE_CHECKOUT_CLI: "1" });
    assert.equal(runsFallback.status, 0, runsFallback.stderr);
    assert.deepEqual(JSON.parse(runsFallback.stdout), { ok: true, forwarded: true });

    // 3. Successful update v1.0.1 writes new tag and creates a pre-update backup.
    healthStatus = 200;
    const updOk = await thermite(["update", "v1.0.1"]);
    assert.equal(updOk.status, 0, updOk.stderr);
    const envAfterOk = await readFile(envFile, "utf8");
    assert.match(envAfterOk, /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.1$/m);
    const backups = await readdir(join(dataDir, "backups"));
    assert.ok(
      backups.some((f) => f.startsWith("pre-update-") && f.endsWith(".sql.gz")),
      "Expected pre-update backup file",
    );

    // LOW #19: non-numeric health timeout env var rejected BEFORE mutating .env or arithmetic.
    const badTimeout = await thermite(["update", "v1.0.2"], {
      THERMITE_HEALTH_TIMEOUT: "1+$(id)",
    });
    assert.notEqual(badTimeout.status, 0);
    assert.match(badTimeout.stderr, /Invalid THERMITE_HEALTH_TIMEOUT/);
    assert.match(
      await readFile(envFile, "utf8"),
      /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.1$/m,
      ".env must stay untouched when health env validation fails",
    );

    // 4. Failed health check (503) on v1.0.2-broken automatically rolls back .env to v1.0.1 and re-runs up -d.
    await writeFile(dockerLog, "", "utf8");
    healthStatus = 503;
    const updFail = await thermite(["update", "v1.0.2-broken"]);
    assert.notEqual(updFail.status, 0, "Expected non-zero exit when health check fails");
    assert.match(updFail.stderr, /rolling back/i);
    const envAfterRollback = await readFile(envFile, "utf8");
    assert.match(
      envAfterRollback,
      /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.1$/m,
      "Expected .env rolled back to v1.0.1",
    );
    const rollbackLog = (await readFile(dockerLog, "utf8")).trim().split("\n");
    const upCalls = rollbackLog.filter((l) => l.includes(" up -d --no-build"));
    assert.equal(
      upCalls.length,
      2,
      "Expected initial up -d --no-build plus rollback up -d --no-build",
    );

    // 5. CRITICAL #2: Symlink-in-receipts attack MUST leave secret.key untouched!
    healthStatus = 200;
    const reqDir = join(dataDir, "control", "requests");
    const rcptDir = join(dataDir, "control", "receipts");
    const pwnReceipt = join(rcptDir, "pwn.receipt.json");
    await symlink(secretKeyPath, pwnReceipt);
    await writeFile(join(reqDir, "pwn.json"), JSON.stringify({ action: "shell" }), "utf8");

    const applySymlinkAttack = await thermite(["apply"]);
    assert.notEqual(applySymlinkAttack.status, 0);
    assert.equal(
      await readFile(secretKeyPath, "utf8"),
      originalSecret,
      "secret.key must NEVER be overwritten via a symlink in control/receipts",
    );
    const rcptLst = await lstat(pwnReceipt);
    assert.equal(rcptLst.isSymbolicLink(), false, "receipt symlink must be atomically replaced");
    assert.equal(rcptLst.mode & 0o777, 0o600);
    assert.equal(
      (JSON.parse(await readFile(pwnReceipt, "utf8")) as { status: string }).status,
      "rejected",
    );

    // Valid apply requests succeed cleanly.
    await writeFile(
      join(reqDir, "01-update.json"),
      JSON.stringify({ action: "update", version: "v1.0.3" }),
      "utf8",
    );
    await writeFile(join(reqDir, "02-backup.json"), JSON.stringify({ action: "backup" }), "utf8");
    const applyOk = await thermite(["apply"]);
    assert.equal(applyOk.status, 0, applyOk.stderr);
    assert.match(
      await readFile(envFile, "utf8"),
      /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.3$/m,
    );
    assert.deepEqual(await readdir(reqDir), []);
    const rcpt1 = JSON.parse(await readFile(join(rcptDir, "01-update.receipt.json"), "utf8")) as {
      status: string;
    };
    const rcpt2 = JSON.parse(await readFile(join(rcptDir, "02-backup.receipt.json"), "utf8")) as {
      status: string;
    };
    assert.equal(rcpt1.status, "ok");
    assert.equal(rcpt2.status, "ok");

    // Malicious injection, disallowed action, malformed JSON, empty version, and symlink requests rejected.
    const pwnMarker = join(dir, "pwned");
    await writeFile(
      join(reqDir, "03-inject.json"),
      JSON.stringify({ action: "update", version: `v1.0.4; touch ${pwnMarker}` }),
      "utf8",
    );
    await writeFile(
      join(reqDir, "04-cmdsub.json"),
      JSON.stringify({ action: "update", version: "$(id)" }),
      "utf8",
    );
    await writeFile(
      join(reqDir, "05-disallowed.json"),
      JSON.stringify({ action: "shell", version: "v1.0.4" }),
      "utf8",
    );
    await writeFile(join(reqDir, "06-badjson.json"), "{not-valid-json", "utf8");
    await symlink(envFile, join(reqDir, "07-symlink.json"));
    await writeFile(
      join(reqDir, "08-emptyver.json"),
      JSON.stringify({ action: "update", version: "" }),
      "utf8",
    );

    const applyBad = await thermite(["apply"]);
    assert.notEqual(applyBad.status, 0);
    assert.equal(existsSync(pwnMarker), false, "Shell injection must never execute");
    assert.deepEqual(await readdir(reqDir), [], "Rejected requests must be drained from requests/");
    assert.match(
      await readFile(envFile, "utf8"),
      /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.3$/m,
      ".env must stay unchanged after rejected requests",
    );
    for (const id of [
      "03-inject",
      "04-cmdsub",
      "05-disallowed",
      "06-badjson",
      "07-symlink",
      "08-emptyver",
    ]) {
      const r = JSON.parse(await readFile(join(rcptDir, `${id}.receipt.json`), "utf8")) as {
        status: string;
      };
      assert.equal(r.status, "rejected", `Expected rejected receipt for ${id}`);
    }

    // 6. rotate-key guards active sealed secrets and succeeds cleanly with --force.
    const rotBlocked = await thermite(["rotate-key"]);
    assert.notEqual(rotBlocked.status, 0);
    assert.match(rotBlocked.stderr, /sealed secret/i);

    const rotOk = await thermite(["rotate-key", "--force"]);
    assert.equal(rotOk.status, 0, rotOk.stderr);
    const rotated = (await readFile(secretKeyPath, "utf8")).trim();
    assert.match(rotated, /^[0-9a-f]{64}$/);
    assert.notEqual(rotated, originalSecret);
    assert.equal((await stat(secretKeyPath)).mode & 0o777, 0o400);
    const etcEntries = await readdir(etcDir);
    assert.ok(etcEntries.some((f) => f.startsWith("secret.key.bak.")));

    // 7. HIGH #9: `uninstall --purge` refuses unsafe/system/relative/non-thermite paths,
    //    and succeeds cleanly on valid thermite-scoped directories.
    const unsafeCases: Array<Record<string, string>> = [
      { THERMITE_DATA: "/" },
      { THERMITE_ETC: "/etc" },
      { THERMITE_DATA: "/var/lib" },
      { THERMITE_HOME: "/opt" },
      { THERMITE_DATA: "/tmp" },
      { THERMITE_DATA: "relative/thermite" },
      { THERMITE_DATA: join(dir, "unrelated-folder") },
    ];
    for (const badEnv of unsafeCases) {
      const res = await thermite(["uninstall", "--purge"], {
        ...badEnv,
        THERMITE_BIN_LINK: join(dir, "thermite-bin"),
        THERMITE_SYSTEMD_DIR: join(dir, "systemd"),
      });
      assert.notEqual(res.status, 0, `uninstall --purge must refuse ${JSON.stringify(badEnv)}`);
      assert.match(res.stderr, /Refusing unsafe/i);
    }

    // Safe purge removes thermite-home, thermite-data, and thermite-etc cleanly.
    const safeBin = join(dir, "thermite-bin");
    await writeFile(safeBin, "", "utf8");
    const uninstallOk = await thermite(["uninstall", "--purge"], {
      THERMITE_BIN_LINK: safeBin,
      THERMITE_SYSTEMD_DIR: join(dir, "systemd"),
    });
    assert.equal(uninstallOk.status, 0, uninstallOk.stderr);
    assert.equal(existsSync(homeDir), false);
    assert.equal(existsSync(dataDir), false);
    assert.equal(existsSync(etcDir), false);
    assert.equal(existsSync(safeBin), false);
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("official Node 22 SHA-256 install, checksum rejection, symlink preservation, PATH override, and join.sh manifest copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-node22-test-"));
  const nodeArch = process.arch === "arm64" ? "arm64" : "x64";
  const nodeVer = "22.23.4";
  const linuxTarName = `node-v${nodeVer}-linux-${nodeArch}.tar.gz`;
  const darwinTarName = `node-v${nodeVer}-darwin-${nodeArch}.tar.gz`;

  // Build a real .tar.gz containing a Node 22 wrapper that delegates to the real Node binary
  // and a fake npm that verifies workspace package.json manifests exist during `npm ci --omit=dev`.
  const tarRoot = join(dir, "tar-root");
  const pkgTop = join(tarRoot, `node-v${nodeVer}-linux-${nodeArch}`);
  const pkgBin = join(pkgTop, "bin");
  const npmReceipt = join(dir, "npm-ci-receipt.txt");
  await mkdir(pkgBin, { recursive: true });
  await writeFile(
    join(pkgBin, "node"),
    `#!/bin/sh
if [ "\${1:-}" = "-v" ]; then
  printf 'v%s\\n' '${nodeVer}'
  exit 0
fi
exec '${process.execPath.replaceAll("'", "'\\''")}' "$@"
`,
    "utf8",
  );
  await writeFile(
    join(pkgBin, "npm"),
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" > '${npmReceipt}'
ls packages/*/package.json >> '${npmReceipt}'
mkdir -p node_modules
exit 0
`,
    "utf8",
  );
  await writeFile(join(pkgBin, "npx"), "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(join(pkgBin, "node"), 0o755);
  await chmod(join(pkgBin, "npm"), 0o755);
  await chmod(join(pkgBin, "npx"), 0o755);

  const tarballPath = join(dir, linuxTarName);
  const tarBuild = await runCmd("tar", [
    "-czf",
    tarballPath,
    "-C",
    tarRoot,
    `node-v${nodeVer}-linux-${nodeArch}`,
  ]);
  assert.equal(tarBuild.status, 0, tarBuild.stderr);
  const tarballBytes = await readFile(tarballPath);
  const validSha = createHash("sha256").update(tarballBytes).digest("hex");
  const badSha = "0".repeat(64);

  // Fake old distro Node v20.19.2 placed ahead of system PATH (simulates Debian 13 /usr/bin/node).
  const oldNodeDir = join(dir, "old-node-bin");
  await mkdir(oldNodeDir, { recursive: true });
  await writeFile(
    join(oldNodeDir, "node"),
    `#!/bin/sh\nif [ "\${1:-}" = "-v" ]; then printf 'v20.19.2\\n'; exit 0; fi\nexit 99\n`,
    "utf8",
  );
  await writeFile(join(oldNodeDir, "brew"), "#!/bin/sh\nexit 1\n", "utf8");
  await chmod(join(oldNodeDir, "node"), 0o755);
  await chmod(join(oldNodeDir, "brew"), 0o755);
  const oldNodePath = `${oldNodeDir}:${process.env.PATH ?? ""}`;

  let shasumMode: "valid" | "bad" | "missing" = "valid";
  const server = createServer((req, res) => {
    if (req.url === `/v${nodeVer}/SHASUMS256.txt`) {
      res.writeHead(200, { "content-type": "text/plain" });
      if (shasumMode === "missing") {
        res.end(`${validSha}  node-v${nodeVer}-other.tar.gz\n`);
      } else {
        const hash = shasumMode === "valid" ? validSha : badSha;
        res.end(`${hash}  ${linuxTarName}\n${hash}  ${darwinTarName}\n`);
      }
      return;
    }
    if (req.url === `/v${nodeVer}/${linuxTarName}` || req.url === `/v${nodeVer}/${darwinTarName}`) {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(tarballBytes);
      return;
    }
    if (req.method === "GET" && req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ valid: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. setup.sh --dry-run with distro v20.19.2 plans official Node 22 install into THERMITE_HOME/node.
    const setupHome = join(dir, "setup-thermite");
    const linkDir = join(dir, "usr-local-bin");
    await mkdir(linkDir, { recursive: true });
    const dryOld = await runCmd("bash", [repoFile("setup.sh"), "--dry-run"], {
      env: {
        ...process.env,
        PATH: oldNodePath,
        THERMITE_HOME: setupHome,
        THERMITE_NODE_VERSION: nodeVer,
        THERMITE_NODE_DIST_URL: baseUrl,
      },
    });
    assert.equal(dryOld.status, 0, dryOld.stderr);
    assert.ok(
      dryOld.stdout.includes(`will install official Node.js v${nodeVer} into ${setupHome}/node`),
    );

    const runEnsureNode = (extraEnv: NodeJS.ProcessEnv) =>
      runCmd("bash", ["-c", 'source "$1"; ensure_node', "_", repoFile("setup.sh")], {
        env: {
          ...process.env,
          PATH: oldNodePath,
          THERMITE_HOME: setupHome,
          THERMITE_NODE_VERSION: nodeVer,
          THERMITE_NODE_DIST_URL: baseUrl,
          THERMITE_NODE_BIN_LINK_DIR: linkDir,
          ...extraEnv,
        },
      });

    // 2. setup.sh ensure_node rejects bad SHA-256 and missing SHASUMS256 entry without installing.
    shasumMode = "bad";
    const badRes = await runEnsureNode({});
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr, /SHA-256 checksum mismatch/i);
    assert.equal(existsSync(join(setupHome, "node")), false);

    shasumMode = "missing";
    const missingRes = await runEnsureNode({});
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stderr, /Missing or invalid SHA-256/i);
    assert.equal(existsSync(join(setupHome, "node")), false);

    // 3. setup.sh ensure_node succeeds with matching SHA-256 and symlinks node/npm/npx into linkDir.
    shasumMode = "valid";
    const okRes = await runEnsureNode({});
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(existsSync(join(setupHome, "node", "bin", "node")), true);
    for (const binName of ["node", "npm", "npx"]) {
      const target = await readlink(join(linkDir, binName));
      assert.equal(target, join(setupHome, "node", "bin", binName));
    }

    // 4. Re-running setup.sh --dry-run finds THERMITE_HOME/node/bin/node ahead of v20.19.2.
    const dryAfter = await runCmd("bash", [repoFile("setup.sh"), "--dry-run"], {
      env: {
        ...process.env,
        PATH: oldNodePath,
        THERMITE_HOME: setupHome,
        THERMITE_NODE_VERSION: nodeVer,
      },
    });
    assert.equal(dryAfter.status, 0, dryAfter.stderr);
    assert.ok(dryAfter.stdout.includes(`[ok]   Node.js: v${nodeVer} (>= 22.19)`));

    // 5. ensure_node NEVER clobbers an existing user-installed /usr/local/bin/node.
    const setupHome2 = join(dir, "setup-thermite-2");
    const userBinDir = join(dir, "user-local-bin");
    await mkdir(userBinDir, { recursive: true });
    const userNode = join(userBinDir, "node");
    await writeFile(userNode, "#!/bin/sh\necho user-custom-node\n", "utf8");
    await chmod(userNode, 0o755);
    const keepUser = await runEnsureNode({
      THERMITE_HOME: setupHome2,
      THERMITE_NODE_BIN_LINK_DIR: userBinDir,
    });
    assert.equal(keepUser.status, 0, keepUser.stderr);
    assert.equal((await lstat(userNode)).isSymbolicLink(), false);
    assert.ok((await readFile(userNode, "utf8")).includes("user-custom-node"));

    // 6. deploy/thermite prepends THERMITE_HOME/node/bin so CLI passthrough uses Node 22 over v20.19.2.
    const cliLog = join(dir, "deploy-cli.log");
    await mkdir(join(setupHome, "app", "packages", "cli", "src"), { recursive: true });
    await writeFile(
      join(setupHome, "app", "packages", "cli", "src", "bin.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(cliLog)}, process.argv.slice(2).join(" "));\n`,
      "utf8",
    );
    const thermiteCli = await runCmd(repoFile("deploy/thermite"), ["runner", "--check"], {
      env: {
        ...process.env,
        PATH: oldNodePath,
        THERMITE_HOME: setupHome,
      },
    });
    assert.equal(thermiteCli.status, 0, thermiteCli.stderr);
    assert.equal(await readFile(cliLog, "utf8"), "runner --check");

    // 7. join.sh rejects bad SHA-256 and succeeds with valid SHA-256, preserving node/ across bundle
    //    install, copying workspace packages/*/package.json + plugins/net-wireguard, and writing PATH in wrapper.
    const mockSrcNoNm = join(dir, "mock-src-no-nm");
    const joinAppDir = join(dir, "join-app");
    const joinBinDir = join(dir, "join-bin");
    const joinBinLink = join(joinBinDir, "thermite");
    const joinWrapLog = join(dir, "join-wrap.log");
    await mkdir(join(mockSrcNoNm, "packages", "core"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "packages", "runner"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "packages", "cli", "src"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "packages", "control"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "packages", "ui"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "plugins", "p2p-webrtc", "src"), { recursive: true });
    await mkdir(join(mockSrcNoNm, "plugins", "net-wireguard", "src"), { recursive: true });
    await mkdir(joinBinDir, { recursive: true });
    await writeFile(
      join(mockSrcNoNm, "package.json"),
      '{"name":"thermite","type":"module"}\n',
      "utf8",
    );
    await writeFile(join(mockSrcNoNm, "package-lock.json"), "{}\n", "utf8");
    await writeFile(
      join(mockSrcNoNm, "packages", "core", "package.json"),
      '{"name":"@thermite/core"}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "packages", "runner", "package.json"),
      '{"name":"@thermite/runner"}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "packages", "cli", "package.json"),
      '{"name":"@thermite/cli"}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "packages", "control", "package.json"),
      '{"name":"@thermite/control"}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "packages", "ui", "package.json"),
      '{"name":"@thermite/ui"}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "plugins", "p2p-webrtc", "plugin.json"),
      '{"name":"p2p-webrtc","extensions":{"com.usethermite":{"runner":"./src/runner-adapter.ts"}}}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "plugins", "p2p-webrtc", "src", "runner-adapter.ts"),
      "export const webrtc = true;\n",
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "plugins", "net-wireguard", "plugin.json"),
      '{"name":"net-wireguard","extensions":{"com.usethermite":{"runner":"./src/index.ts"}}}\n',
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "plugins", "net-wireguard", "src", "index.ts"),
      "export const wg = true;\n",
      "utf8",
    );
    await writeFile(
      join(mockSrcNoNm, "packages", "cli", "src", "bin.ts"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(joinWrapLog)}, process.argv.slice(2).join(" ") + "\\n");\n`,
      "utf8",
    );

    const joinShell =
      (await runCmd("sh", ["-c", "command -v dash >/dev/null 2>&1"])).status === 0 ? "dash" : "sh";
    const joinEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: oldNodePath,
      THERMITE_BIN: "",
      THERMITE_SOURCE_DIR: mockSrcNoNm,
      THERMITE_RUNNER_APP_DIR: joinAppDir,
      THERMITE_BIN_LINK: joinBinLink,
      THERMITE_NODE_VERSION: nodeVer,
      THERMITE_NODE_DIST_URL: baseUrl,
    };

    shasumMode = "bad";
    const joinBadSha = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_badsha",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "join-cfg-bad"),
        "--yes",
      ],
      { env: joinEnv },
    );
    assert.notEqual(joinBadSha.status, 0);
    assert.match(joinBadSha.stderr, /SHA-256 checksum mismatch/i);
    assert.equal(existsSync(join(joinAppDir, "node")), false);

    shasumMode = "valid";
    const joinOk = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_node22",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "join-cfg"),
        "--yes",
      ],
      { env: joinEnv },
    );
    assert.equal(joinOk.status, 0, joinOk.stderr);

    // Installed Node 22 must survive install_thin_runner_bundle swap!
    assert.equal(existsSync(join(joinAppDir, "node", "bin", "node")), true);
    // All workspace package.json manifests and both plugins must be present.
    const receipt = await readFile(npmReceipt, "utf8");
    assert.ok(receipt.includes("ci --omit=dev"));
    assert.ok(receipt.includes("packages/control/package.json"));
    assert.ok(receipt.includes("packages/ui/package.json"));
    assert.equal(
      existsSync(join(joinAppDir, "plugins", "p2p-webrtc", "src", "runner-adapter.ts")),
      true,
    );
    assert.equal(existsSync(join(joinAppDir, "plugins", "net-wireguard", "src", "index.ts")), true);

    // Wrapper includes PATH with app/node/bin + /opt/thermite/node/bin and works even when oldNodeDir is first in PATH.
    const wrapperSrc = await readFile(join(joinAppDir, "bin", "thermite"), "utf8");
    assert.ok(wrapperSrc.includes(`${joinAppDir}/node/bin:/opt/thermite/node/bin`));
    assert.ok(wrapperSrc.includes("export PATH"));

    const runWrapped = await runCmd(joinBinLink, ["runner"], {
      env: { ...process.env, PATH: oldNodePath },
    });
    assert.equal(runWrapped.status, 0, runWrapped.stderr);
    const wrapOut = await readFile(joinWrapLog, "utf8");
    assert.ok(wrapOut.includes(`join ${baseUrl} --token thm_join_node22 --wall host`));
    assert.ok(wrapOut.includes("runner\n"));
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup.sh and join.sh list missing downloads/installs and require [y/N] confirmation or --yes before any mutation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-confirm-test-"));
  const nodeArch = process.arch === "arm64" ? "arm64" : "x64";
  const nodeOs = process.platform === "darwin" ? "darwin" : "linux";
  const nodeVer = "22.23.4";
  const linuxTarName = `node-v${nodeVer}-linux-${nodeArch}.tar.gz`;
  const darwinTarName = `node-v${nodeVer}-darwin-${nodeArch}.tar.gz`;
  const hostTarName = `node-v${nodeVer}-${nodeOs}-${nodeArch}.tar.gz`;

  // Build a real .tar.gz containing a Node 22 wrapper that delegates to the real Node binary.
  const tarRoot = join(dir, "tar-root");
  const pkgTop = join(tarRoot, `node-v${nodeVer}-${nodeOs}-${nodeArch}`);
  const pkgBin = join(pkgTop, "bin");
  await mkdir(pkgBin, { recursive: true });
  await writeFile(
    join(pkgBin, "node"),
    `#!/bin/sh
if [ "\${1:-}" = "-v" ]; then
  printf 'v%s\\n' '${nodeVer}'
  exit 0
fi
exec '${process.execPath.replaceAll("'", "'\\''")}' "$@"
`,
    "utf8",
  );
  await writeFile(join(pkgBin, "npm"), "#!/bin/sh\nmkdir -p node_modules\nexit 0\n", "utf8");
  await writeFile(join(pkgBin, "npx"), "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(join(pkgBin, "node"), 0o755);
  await chmod(join(pkgBin, "npm"), 0o755);
  await chmod(join(pkgBin, "npx"), 0o755);

  const tarballPath = join(dir, hostTarName);
  const tarBuild = await runCmd("tar", [
    "-czf",
    tarballPath,
    "-C",
    tarRoot,
    `node-v${nodeVer}-${nodeOs}-${nodeArch}`,
  ]);
  assert.equal(tarBuild.status, 0, tarBuild.stderr);
  const tarballBytes = await readFile(tarballPath);
  const validSha = createHash("sha256").update(tarballBytes).digest("hex");

  // Fake old distro Node v20.19.2 ahead of PATH (plus failing brew on macOS).
  const oldNodeDir = join(dir, "old-node-bin");
  await mkdir(oldNodeDir, { recursive: true });
  await writeFile(
    join(oldNodeDir, "node"),
    `#!/bin/sh\nif [ "\${1:-}" = "-v" ]; then printf 'v20.19.2\\n'; exit 0; fi\nexit 99\n`,
    "utf8",
  );
  await writeFile(join(oldNodeDir, "brew"), "#!/bin/sh\nexit 1\n", "utf8");
  await chmod(join(oldNodeDir, "node"), 0o755);
  await chmod(join(oldNodeDir, "brew"), 0o755);
  const oldNodePath = `${oldNodeDir}:${process.env.PATH ?? ""}`;

  // Fake docker + compose binary directory so setup.sh summary sees a working engine cleanly.
  const fakeDockerDir = join(dir, "fake-docker-bin");
  await mkdir(fakeDockerDir, { recursive: true });
  await writeFile(join(fakeDockerDir, "docker"), "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(join(fakeDockerDir, "docker"), 0o755);

  // Standalone copy of setup.sh outside the repo checkout so remote tarball listing is tested too.
  const standaloneSetupSh = join(dir, "setup.sh");
  await writeFile(standaloneSetupSh, await readFile(repoFile("setup.sh"), "utf8"), "utf8");
  await chmod(standaloneSetupSh, 0o755);

  // Mock source checkout without node_modules to verify local copy + npm ci summary lines.
  const mockSrcNoNm = join(dir, "mock-src-no-nm");
  await mkdir(join(mockSrcNoNm, "packages", "cli", "src"), { recursive: true });
  await mkdir(join(mockSrcNoNm, "deploy"), { recursive: true });
  await writeFile(join(mockSrcNoNm, "packages", "cli", "src", "bin.ts"), "export {};\n", "utf8");
  await writeFile(join(mockSrcNoNm, "deploy", "Dockerfile"), "FROM node:22\n", "utf8");

  let nodeDownloads = 0;
  let preflightCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === `/v${nodeVer}/SHASUMS256.txt`) {
      nodeDownloads += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${validSha}  ${linuxTarName}\n${validSha}  ${darwinTarName}\n`);
      return;
    }
    if (req.url === `/v${nodeVer}/${linuxTarName}` || req.url === `/v${nodeVer}/${darwinTarName}`) {
      nodeDownloads += 1;
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(tarballBytes);
      return;
    }
    if (req.method === "GET" && req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      preflightCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ valid: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // --- Part 1: setup.sh install plan & confirmation ---
    const setupHome = join(dir, "setup-home");
    const setupEtc = join(dir, "setup-etc");
    const setupData = join(dir, "setup-data");
    const setupBinLink = join(dir, "setup-bin", "thermite");
    const setupNodeLinkDir = join(dir, "setup-node-links");
    const setupMutationLog = join(dir, "setup-mutations.log");
    await mkdir(setupNodeLinkDir, { recursive: true });

    // Harness runs real setup.sh main() with real preflight + real confirm_install_plan + real ensure_node,
    // while stubbing root-only system mutations (engine/layout/systemd) into setupMutationLog.
    const setupHarness = `
source "$1"
shift
id() {
  if [[ "$#" -eq 1 && "$1" == "-u" ]]; then
    printf '0\\n'
    return 0
  fi
  command id "$@"
}
eval "orig_run_preflight() $(declare -f run_preflight | sed '1d')"
run_preflight() {
  orig_run_preflight
  PREFLIGHT_FAILURES=0
}
ensure_engine() { printf 'ensure_engine\\n' >> "${setupMutationLog}"; }
setup_layout_and_secrets() { printf 'setup_layout_and_secrets\\n' >> "${setupMutationLog}"; }
build_local_image_if_needed() { printf 'build_local_image_if_needed\\n' >> "${setupMutationLog}"; }
start_and_verify() { printf 'start_and_verify\\n' >> "${setupMutationLog}"; }
print_finish() { printf 'print_finish\\n' >> "${setupMutationLog}"; }
main "$@"
`;
    const setupBaseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeDockerDir}:${oldNodePath}`,
      THERMITE_HOME: setupHome,
      THERMITE_ETC: setupEtc,
      THERMITE_DATA: setupData,
      THERMITE_BIN_LINK: setupBinLink,
      THERMITE_NODE_VERSION: nodeVer,
      THERMITE_NODE_DIST_URL: baseUrl,
      THERMITE_NODE_BIN_LINK_DIR: setupNodeLinkDir,
    };
    const runSetup = (
      setupPath: string,
      args: readonly string[],
      opts?: { env?: NodeJS.ProcessEnv; stdin?: string; detached?: boolean },
    ) =>
      runCmd("bash", ["-c", setupHarness, "_", setupPath, ...args], {
        env: { ...setupBaseEnv, ...opts?.env },
        stdin: opts?.stdin,
        detached: opts?.detached,
      });

    // 1a. Answering 'n' lists exact missing downloads/installs, exits 1, and makes ZERO mutations/downloads.
    const expectedLinuxNodeUrl = `${baseUrl}/v${nodeVer}/${linuxTarName}`;
    const setupDeclineN = await runSetup(standaloneSetupSh, [], {
      env: { THERMITE_CONFIRM_STDIN: "1" },
      stdin: "n\n",
      detached: true,
    });
    assert.equal(setupDeclineN.status, 1);
    assert.ok(setupDeclineN.stdout.includes("System packages: none (reusing docker)"));
    assert.ok(setupDeclineN.stdout.includes(expectedLinuxNodeUrl));
    assert.ok(setupDeclineN.stdout.includes(`${setupHome}/node`));
    assert.ok(setupDeclineN.stdout.includes("SHA-256"));
    assert.ok(
      setupDeclineN.stdout.includes(
        "https://github.com/iammrduncan/thermite/archive/refs/tags/v1.0.0-alpha.4.tar.gz",
      ),
    );
    assert.ok(
      setupDeclineN.stdout.includes(
        "Control image: pull ghcr.io/iammrduncan/thermite:v1.0.0-alpha.4",
      ),
    );
    assert.ok(
      setupDeclineN.stdout.includes(
        "Compose images: nats:2.15.1-alpine, pgvector/pgvector:0.8.7-pg18-trixie",
      ),
    );
    assert.ok(setupDeclineN.stdout.includes("thermite-runner.service"));
    assert.ok(
      setupDeclineN.stdout.includes(
        "Proceed with downloading and installing the items above? [y/N]",
      ),
    );
    assert.ok(setupDeclineN.stderr.includes("setup.sh: cancelled by user; no changes were made."));
    assert.equal(nodeDownloads, 0, "Declining setup.sh must perform zero downloads");
    assert.equal(existsSync(setupHome), false, "Declining setup.sh must create no directories");
    assert.equal(existsSync(setupMutationLog), false, "Declining setup.sh must run no mutations");

    // 1b. Answering empty Enter (default No) also cancels cleanly with zero mutations.
    const setupDeclineEmpty = await runSetup(standaloneSetupSh, ["--no-runner"], {
      env: { THERMITE_CONFIRM_STDIN: "1", THERMITE_SOURCE_DIR: mockSrcNoNm },
      stdin: "\n",
      detached: true,
    });
    assert.equal(setupDeclineEmpty.status, 1);
    assert.ok(
      setupDeclineEmpty.stdout.includes(
        `copy from ${mockSrcNoNm} + npm ci --omit=dev -> ${setupHome}/app`,
      ),
    );
    assert.ok(
      setupDeclineEmpty.stdout.includes(`build locally from ${mockSrcNoNm}/deploy/Dockerfile`),
    );
    assert.equal(setupDeclineEmpty.stdout.includes("thermite-runner.service"), false);
    assert.ok(
      setupDeclineEmpty.stderr.includes("setup.sh: cancelled by user; no changes were made."),
    );
    assert.equal(nodeDownloads, 0);
    assert.equal(existsSync(setupHome), false);
    assert.equal(existsSync(setupMutationLog), false);

    // 1c. Non-interactive shell without TTY and without --yes refuses cleanly with exit 1 and mentions --yes.
    const setupNonInteractive = await runSetup(standaloneSetupSh, [], {
      detached: true,
    });
    assert.equal(setupNonInteractive.status, 1);
    assert.ok(setupNonInteractive.stderr.includes("setup.sh: non-interactive shell detected"));
    assert.ok(setupNonInteractive.stderr.includes("--yes"));
    assert.equal(nodeDownloads, 0);
    assert.equal(existsSync(setupHome), false);
    assert.equal(existsSync(setupMutationLog), false);

    // 1d. Answering 'y' via THERMITE_CONFIRM_STDIN=1 proceeds and installs Node 22 cleanly.
    const setupAcceptY = await runSetup(standaloneSetupSh, [], {
      env: { THERMITE_CONFIRM_STDIN: "1" },
      stdin: "y\n",
      detached: true,
    });
    assert.equal(setupAcceptY.status, 0, setupAcceptY.stderr);
    assert.ok(nodeDownloads >= 2, "Approving setup.sh should download SHASUMS256 and Node tarball");
    assert.equal(existsSync(join(setupHome, "node", "bin", "node")), true);
    const setupMutLog = await readFile(setupMutationLog, "utf8");
    assert.ok(setupMutLog.includes("ensure_engine"));
    assert.ok(setupMutLog.includes("setup_layout_and_secrets"));

    // 1e. Passing --yes non-interactively proceeds without prompting and reports Node.js as already installed.
    await rm(setupMutationLog, { force: true });
    const downloadsBeforeYes = nodeDownloads;
    const setupAutoYes = await runSetup(standaloneSetupSh, ["--yes"], {
      detached: true,
    });
    assert.equal(setupAutoYes.status, 0, setupAutoYes.stderr);
    assert.ok(setupAutoYes.stdout.includes(`Node.js: already installed (v${nodeVer})`));
    assert.equal(setupAutoYes.stdout.includes(expectedLinuxNodeUrl), false);
    assert.ok(setupAutoYes.stdout.includes("Auto-approved (--yes); proceeding."));
    assert.equal(nodeDownloads, downloadsBeforeYes, "Already-installed Node must not re-download");
    assert.ok((await readFile(setupMutationLog, "utf8")).includes("setup_layout_and_secrets"));

    // 1f. THERMITE_YES=true also auto-approves without prompting.
    const setupEnvYes = await runSetup(standaloneSetupSh, [], {
      env: { THERMITE_YES: "true" },
      detached: true,
    });
    assert.equal(setupEnvYes.status, 0, setupEnvYes.stderr);
    assert.ok(setupEnvYes.stdout.includes("Auto-approved (--yes); proceeding."));

    // 1g. When no container engine is present, setup.sh lists the exact missing system packages to install.
    const setupMissingEngine = await runCmd(
      "bash",
      [
        "-c",
        `
source "$1"
DETECTED_ENGINE="podman"
DETECTED_PKG_MGR="apt-get"
engine_needs_install() { return 0; }
print_install_summary
`,
        "_",
        standaloneSetupSh,
      ],
      { env: { ...setupBaseEnv, PATH: oldNodePath } },
    );
    assert.equal(setupMissingEngine.status, 0, setupMissingEngine.stderr);
    assert.ok(
      setupMissingEngine.stdout.includes(
        "System packages: install podman podman-compose openssl curl tar (via apt-get)",
      ),
    );

    // --- Part 2: join.sh (under dash when available, else sh) join plan & confirmation ---
    const joinShell =
      (await runCmd("sh", ["-c", "command -v dash >/dev/null 2>&1"])).status === 0 ? "dash" : "sh";
    const joinAppDir = join(dir, "join-app");
    const joinCfgDir = join(dir, "join-cfg");
    const joinBinDir = join(dir, "join-bin");
    const joinBinLink = join(joinBinDir, "thermite");
    const joinLog = join(dir, "join-confirm.log");
    const fakeCli = join(dir, "fake-thermite-confirm");
    await mkdir(joinBinDir, { recursive: true });
    await writeFile(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${joinLog}"\nexit 0\n`, "utf8");
    await chmod(fakeCli, 0o755);

    const joinBaseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: oldNodePath,
      THERMITE_BIN: fakeCli,
      THERMITE_RUNNER_APP_DIR: joinAppDir,
      THERMITE_BIN_LINK: joinBinLink,
      THERMITE_NODE_VERSION: nodeVer,
      THERMITE_NODE_DIST_URL: baseUrl,
    };
    const expectedHostNodeUrl = `${baseUrl}/v${nodeVer}/${hostTarName}`;
    const expectedService = process.platform === "darwin" ? "launchd" : "systemd";

    // 2a. --dry-run exits 0 cleanly without prompting even in a detached non-interactive shell,
    //     and accurately lists missing Node URL + missing CLI bundle source.
    const joinDryBundle = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_dry_plan",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
        "--dry-run",
      ],
      {
        env: { ...joinBaseEnv, THERMITE_BIN: "", THERMITE_SOURCE_DIR: mockSrcNoNm },
        detached: true,
      },
    );
    assert.equal(joinDryBundle.status, 0, joinDryBundle.stderr);
    assert.ok(joinDryBundle.stdout.includes(expectedHostNodeUrl));
    assert.ok(joinDryBundle.stdout.includes(`${joinAppDir}/node`));
    assert.ok(
      joinDryBundle.stdout.includes(
        `copy from ${mockSrcNoNm} + npm ci --omit=dev -> ${joinAppDir} + ${joinBinLink}`,
      ),
    );
    assert.ok(joinDryBundle.stdout.includes(joinCfgDir));
    assert.ok(joinDryBundle.stdout.includes(`service: ${expectedService}`));

    // Also verify remote release tarball listing when neither CLI nor THERMITE_SOURCE_DIR is present.
    const joinDryRemote = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_dry_remote",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
        "--dry-run",
      ],
      {
        env: {
          ...joinBaseEnv,
          // npm adds the linked workspace CLI to PATH. This case models a machine without it.
          PATH: oldNodePath
            .split(":")
            .filter((dir) => !existsSync(join(dir, "thermite")))
            .join(":"),
          THERMITE_BIN: "",
          THERMITE_SOURCE_DIR: "",
        },
        detached: true,
      },
    );
    assert.equal(joinDryRemote.status, 0, joinDryRemote.stderr);
    assert.ok(
      joinDryRemote.stdout.includes(
        `download https://github.com/iammrduncan/thermite/archive/refs/tags/v1.0.0-alpha.4.tar.gz + npm ci --omit=dev -> ${joinAppDir} + ${joinBinLink}`,
      ),
    );

    // 2b. Non-interactive join.sh (detached, no TTY, no --yes) refuses with exit 1, mentions --yes,
    //     makes ZERO downloads, writes ZERO files, and does NOT invoke thermite join!
    const downloadsBeforeJoin = nodeDownloads;
    const joinNonInteractive = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_nonint",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
      ],
      { env: joinBaseEnv, detached: true },
    );
    assert.equal(joinNonInteractive.status, 1);
    assert.ok(joinNonInteractive.stdout.includes(expectedHostNodeUrl));
    assert.ok(joinNonInteractive.stdout.includes(`reusing existing CLI: ${fakeCli}`));
    assert.ok(joinNonInteractive.stderr.includes("join.sh: non-interactive shell detected"));
    assert.ok(joinNonInteractive.stderr.includes("--yes"));
    assert.equal(nodeDownloads, downloadsBeforeJoin);
    assert.equal(existsSync(joinAppDir), false);
    assert.equal(existsSync(joinCfgDir), false);
    assert.equal(existsSync(joinLog), false);
    assert.ok(preflightCalls >= 1);

    // 2c. Answering 'n' via THERMITE_CONFIRM_STDIN=1 cancels cleanly with exit 1 and zero mutations.
    const joinDeclineN = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_decline_n",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
      ],
      {
        env: { ...joinBaseEnv, THERMITE_CONFIRM_STDIN: "1" },
        stdin: "n\n",
        detached: true,
      },
    );
    assert.equal(joinDeclineN.status, 1);
    assert.ok(joinDeclineN.stderr.includes("join.sh: cancelled by user; no changes were made."));
    assert.equal(nodeDownloads, downloadsBeforeJoin);
    assert.equal(existsSync(joinAppDir), false);
    assert.equal(existsSync(joinLog), false);

    // 2d. Answering empty Enter via THERMITE_CONFIRM_STDIN=1 cancels cleanly with exit 1 and zero mutations.
    const joinDeclineEmpty = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_decline_empty",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
      ],
      {
        env: { ...joinBaseEnv, THERMITE_CONFIRM_STDIN: "1" },
        stdin: "\n",
        detached: true,
      },
    );
    assert.equal(joinDeclineEmpty.status, 1);
    assert.ok(
      joinDeclineEmpty.stderr.includes("join.sh: cancelled by user; no changes were made."),
    );
    assert.equal(nodeDownloads, downloadsBeforeJoin);
    assert.equal(existsSync(joinAppDir), false);
    assert.equal(existsSync(joinLog), false);

    // 2e. Answering 'y' via THERMITE_CONFIRM_STDIN=1 proceeds: downloads Node 22 and runs thermite join!
    const joinAcceptY = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_accept_y",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
      ],
      {
        env: { ...joinBaseEnv, THERMITE_CONFIRM_STDIN: "1" },
        stdin: "y\n",
        detached: true,
      },
    );
    assert.equal(joinAcceptY.status, 0, joinAcceptY.stderr);
    assert.ok(nodeDownloads > downloadsBeforeJoin);
    assert.equal(existsSync(join(joinAppDir, "node", "bin", "node")), true);
    assert.ok((await readFile(joinLog, "utf8")).includes("thm_join_accept_y"));

    // 2f. Passing --yes (and -y) non-interactively proceeds without prompting and reports Node as installed.
    const downloadsAfterJoinY = nodeDownloads;
    const joinAutoYes = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        baseUrl,
        "--token",
        "thm_join_autoyes",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
        "--yes",
      ],
      { env: joinBaseEnv, detached: true },
    );
    assert.equal(joinAutoYes.status, 0, joinAutoYes.stderr);
    assert.ok(joinAutoYes.stdout.includes(`Node.js: already installed (v${nodeVer})`));
    assert.ok(joinAutoYes.stdout.includes("Auto-approved (--yes); proceeding."));
    assert.equal(nodeDownloads, downloadsAfterJoinY);
    assert.ok((await readFile(joinLog, "utf8")).includes("thm_join_autoyes"));

    const joinShortY = await runCmd(
      joinShell,
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_short_y",
        "--wall",
        "host",
        "--config-dir",
        joinCfgDir,
        "-y",
      ],
      { env: joinBaseEnv, detached: true },
    );
    assert.equal(joinShortY.status, 0, joinShortY.stderr);
    assert.ok(joinShortY.stdout.includes("Auto-approved (--yes); proceeding."));
    assert.ok((await readFile(joinLog, "utf8")).includes("thm_pair_v1_short_y"));
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy/thermite Debian 13 podman-compose regression: direct podman NATS init, compose cwd, --no-build, and --build override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-podman-compose-test-"));
  const homeDir = join(dir, "thermite-home");
  const dataDir = join(dir, "thermite-data");
  const etcDir = join(dir, "thermite-etc");
  const fakeBinDir = join(dir, "fake-bin");
  const callerCwd = join(dir, "caller-cwd");
  const podmanLog = join(dir, "podman.log");
  const composeLog = join(dir, "podman-compose.log");
  const customEngineLog = join(dir, "custom-engine.log");
  const customComposeLog = join(dir, "custom-compose.log");

  await mkdir(homeDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(etcDir, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });
  await mkdir(callerCwd, { recursive: true });

  await writeFile(join(homeDir, "compose.yaml"), "name: thermite\nservices: {}\n", "utf8");
  await writeFile(join(homeDir, "nats.conf"), "port: 4222\n", "utf8");
  await writeFile(
    join(homeDir, ".env"),
    "THERMITE_IMAGE=ghcr.io/iammrduncan/thermite:v1.0.0\nTHERMITE_UID=1042\nTHERMITE_GID=1043\n",
    "utf8",
  );

  // Stub mimicking Debian 13 podman-compose 1.3.0: crashes exit 125 if ever called with `run` or `--no-deps`,
  // and verifies `./nats.conf` resolves in the working directory on `up`.
  const fakePodmanCompose = join(fakeBinDir, "podman-compose");
  await writeFile(
    fakePodmanCompose,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s|%s\\n' "$(pwd)" "$*" >> "${composeLog}"
if [[ " $* " == *" run "* || " $* " == *" --no-deps "* ]]; then
  printf 'Error: "thermite_db_1" is not a valid container, cannot be used as a dependency: no container with name or ID "thermite_db_1" found\\n' >&2
  exit 125
fi
if [[ " $* " == *" up "* && ! -f ./nats.conf ]]; then
  printf 'Error: relative ./nats.conf missing in cwd %s\\n' "$(pwd)" >&2
  exit 1
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakePodmanCompose, 0o755);

  const fakePodman = join(fakeBinDir, "podman");
  await writeFile(
    fakePodman,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${podmanLog}"
if [[ "$*" == *"--init-nats-config"* ]]; then
  [[ -d "${dataDir}/data" ]] || { printf 'missing data dir\\n' >&2; exit 1; }
  cat > "${dataDir}/nats/users.conf" <<'CONF'
system_account: SYS
accounts {
  THERMITE { jetstream: enabled }
  SYS {}
}
CONF
  chmod 0644 "${dataDir}/nats/users.conf"
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakePodman, 0o755);

  const customEngine = join(dir, "custom-engine");
  await writeFile(
    customEngine,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${customEngineLog}"
if [[ "$*" == *"--init-nats-config"* ]]; then
  cat > "${dataDir}/nats/users.conf" <<'CONF'
system_account: SYS
accounts {
  THERMITE { jetstream: enabled }
  SYS {}
}
CONF
  chmod 0644 "${dataDir}/nats/users.conf"
fi
exit 0
`,
    "utf8",
  );
  await chmod(customEngine, 0o755);

  const customCompose = join(dir, "custom-compose");
  await writeFile(
    customCompose,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${customComposeLog}"
if [[ "$*" == *"--init-nats-config"* ]]; then
  cat > "${dataDir}/nats/users.conf" <<'CONF'
system_account: SYS
accounts {
  THERMITE { jetstream: enabled }
  SYS {}
}
CONF
  chmod 0644 "${dataDir}/nats/users.conf"
fi
exit 0
`,
    "utf8",
  );
  await chmod(customCompose, 0o755);

  try {
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
      THERMITE_HOME: homeDir,
      THERMITE_DATA: dataDir,
      THERMITE_ETC: etcDir,
      THERMITE_COMPOSE_BIN: fakePodmanCompose,
    };

    // 1. Refuse symlinked `${THERMITE_DATA}/data` before running engine.
    await symlink(join(dir, "dangling-data"), join(dataDir, "data"));
    const dataSymlinkRes = await runCmd(repoFile("deploy/thermite"), ["up"], {
      cwd: callerCwd,
      env: baseEnv,
    });
    assert.notEqual(dataSymlinkRes.status, 0);
    assert.match(dataSymlinkRes.stderr, /symlink/i);
    await rm(join(dataDir, "data"));

    // 2. With THERMITE_COMPOSE_BIN=podman-compose (failing 125 on `run --no-deps`) and fake `podman` on PATH,
    //    `thermite up` runs `podman run --rm --network none ... --init-nats-config` first,
    //    then calls `podman-compose` ONLY for `up -d --no-build` from $(dirname "$COMPOSE_FILE").
    const upRes = await runCmd(repoFile("deploy/thermite"), ["up"], {
      cwd: callerCwd,
      env: baseEnv,
    });
    assert.equal(upRes.status, 0, upRes.stderr);

    const podmanLines = (await readFile(podmanLog, "utf8")).trim().split("\n");
    assert.equal(podmanLines.length, 1);
    const podmanInit = podmanLines[0] ?? "";
    assert.ok(podmanInit.startsWith("run --rm --network none --user 1042:1043 "));
    assert.ok(podmanInit.includes("-e THERMITE_DATA_DIR=/var/lib/thermite/data"));
    assert.ok(
      podmanInit.includes("-e THERMITE_NATS_CONFIG_PATH=/var/lib/thermite/nats/users.conf"),
    );
    assert.ok(podmanInit.includes("-e THERMITE_NATS_OMIT_JETSTREAM=1"));
    assert.ok(podmanInit.includes(`-v ${dataDir}/data:/var/lib/thermite/data`));
    assert.ok(podmanInit.includes(`-v ${dataDir}/nats:/var/lib/thermite/nats`));
    assert.ok(podmanInit.includes("ghcr.io/iammrduncan/thermite:v1.0.0"));
    assert.ok(podmanInit.includes("packages/control/src/bin.ts --init-nats-config"));

    const composeLines = (await readFile(composeLog, "utf8")).trim().split("\n");
    assert.equal(composeLines.length, 1);
    const [loggedCwd = "", loggedArgs = ""] = (composeLines[0] ?? "").split("|");
    assert.equal(loggedCwd, homeDir);
    assert.ok(loggedArgs.includes(`-f ${join(homeDir, "compose.yaml")}`));
    assert.ok(loggedArgs.includes(`--env-file ${join(homeDir, ".env")}`));
    assert.ok(loggedArgs.includes("up -d --no-build"));
    assert.equal(loggedArgs.includes(" run "), false);
    assert.equal(loggedArgs.includes("--no-deps"), false);
    assert.equal((await stat(join(dataDir, "nats", "users.conf"))).mode & 0o777, 0o644);

    // 3. Passing `thermite up --build` omits `--no-build`.
    await writeFile(composeLog, "", "utf8");
    const upBuildRes = await runCmd(repoFile("deploy/thermite"), ["up", "--build"], {
      cwd: callerCwd,
      env: baseEnv,
    });
    assert.equal(upBuildRes.status, 0, upBuildRes.stderr);
    const buildLine = (await readFile(composeLog, "utf8")).trim();
    assert.ok(buildLine.includes("up -d --build"));
    assert.equal(buildLine.includes("--no-build"), false);

    // 4. THERMITE_ENGINE_BIN override takes precedence for direct NATS auth init.
    await rm(join(dataDir, "nats", "users.conf"));
    await writeFile(composeLog, "", "utf8");
    const engineOverrideRes = await runCmd(repoFile("deploy/thermite"), ["up"], {
      cwd: callerCwd,
      env: { ...baseEnv, THERMITE_ENGINE_BIN: customEngine },
    });
    assert.equal(engineOverrideRes.status, 0, engineOverrideRes.stderr);
    const customEngineOut = await readFile(customEngineLog, "utf8");
    assert.ok(customEngineOut.includes("run --rm --network none --user 1042:1043 "));
    assert.ok(customEngineOut.includes("--init-nats-config"));
    const composeAfterOverride = (await readFile(composeLog, "utf8")).trim();
    assert.ok(composeAfterOverride.includes("up -d --no-build"));
    assert.equal(composeAfterOverride.includes(" run "), false);

    // 5. Unmapped `*-compose` stub falls back to `run --rm -T --no-deps control ... --init-nats-config`.
    await rm(join(dataDir, "nats", "users.conf"));
    const fallbackRes = await runCmd(repoFile("deploy/thermite"), ["up"], {
      cwd: callerCwd,
      env: {
        ...baseEnv,
        THERMITE_COMPOSE_BIN: customCompose,
      },
    });
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    const fallbackLines = (await readFile(customComposeLog, "utf8")).trim().split("\n");
    assert.equal(fallbackLines.length, 2);
    assert.ok(fallbackLines[0]?.includes("run --rm -T --no-deps control "));
    assert.ok(fallbackLines[0]?.includes("--init-nats-config"));
    assert.ok(fallbackLines[1]?.includes("up -d --no-build"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup.sh start_and_verify cleans stale containers when inactive, logs start progress, and restarts on active local rebuild", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-start-verify-test-"));
  const fakeBinDir = join(dir, "bin");
  const actionLog = join(dir, "actions.log");
  await mkdir(fakeBinDir, { recursive: true });

  const fakeThermite = join(fakeBinDir, "thermite");
  await writeFile(
    fakeThermite,
    `#!/usr/bin/env bash
printf 'thermite %s\\n' "$*" >> "${actionLog}"
exit 0
`,
    "utf8",
  );
  await chmod(fakeThermite, 0o755);

  const fakeSystemctl = join(fakeBinDir, "systemctl");
  await writeFile(
    fakeSystemctl,
    `#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "${actionLog}"
if [[ "\${1:-}" == "is-active" ]]; then
  [[ "\${FAKE_WAS_ACTIVE:-0}" == "1" ]]
  exit $?
fi
if [[ "\${1:-}" == "restart" && "\${FAKE_FAIL_RESTART:-0}" == "1" ]]; then
  exit 1
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakeSystemctl, 0o755);

  const fakeJournalctl = join(fakeBinDir, "journalctl");
  await writeFile(
    fakeJournalctl,
    `#!/usr/bin/env bash
printf 'journalctl %s\\n' "$*" >> "${actionLog}"
printf 'fake-journal-tail\\n'
exit 0
`,
    "utf8",
  );
  await chmod(fakeJournalctl, 0o755);

  const fakeCurl = join(fakeBinDir, "curl");
  await writeFile(fakeCurl, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  await chmod(fakeCurl, 0o755);

  const runStartAndVerify = (opts: {
    wasActive: "0" | "1";
    localBuilt: "0" | "1";
    failRestart?: "0" | "1";
  }) =>
    runCmd(
      "bash",
      [
        "-c",
        `source "$1"; NO_RUNNER=1; LOCAL_IMAGE_BUILT=${opts.localBuilt}; start_and_verify`,
        "_",
        repoFile("setup.sh"),
      ],
      {
        env: {
          ...process.env,
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          THERMITE_BIN_LINK: fakeThermite,
          FAKE_WAS_ACTIVE: opts.wasActive,
          FAKE_FAIL_RESTART: opts.failRestart ?? "0",
        },
      },
    );

  try {
    // 1. Inactive service (fresh boot or retry after failed boot): cleans stale containers without -v before enable --now.
    await writeFile(actionLog, "", "utf8");
    const inactiveRes = await runStartAndVerify({ wasActive: "0", localBuilt: "0" });
    assert.equal(inactiveRes.status, 0, inactiveRes.stderr);
    assert.ok(
      inactiveRes.stdout.includes(
        "Starting Thermite stack (first run pulls PostgreSQL + NATS images)...",
      ),
    );
    const inactiveLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    const downIdx = inactiveLines.indexOf("thermite down");
    const enableIdx = inactiveLines.indexOf(
      "systemctl enable --now thermite.service thermite-control.path",
    );
    assert.ok(downIdx >= 0, "inactive start must invoke 'thermite down' to clear stale containers");
    assert.ok(enableIdx > downIdx, "'thermite down' must run before 'systemctl enable --now'");
    assert.equal(
      inactiveLines.some((l) => l.includes(" -v")),
      false,
      "stale container cleanup must preserve volumes (never pass -v)",
    );

    // 2. Active service + locally rebuilt Control image: skips pre-down and runs systemctl restart.
    await writeFile(actionLog, "", "utf8");
    const activeRebuildRes = await runStartAndVerify({ wasActive: "1", localBuilt: "1" });
    assert.equal(activeRebuildRes.status, 0, activeRebuildRes.stderr);
    assert.ok(
      activeRebuildRes.stdout.includes("Restarting Thermite stack with rebuilt Control image..."),
    );
    const activeLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.equal(activeLines.includes("thermite down"), false);
    assert.ok(activeLines.includes("systemctl restart thermite.service"));

    // 3. Failed restart dumps journalctl tail and dies with clear error message.
    await writeFile(actionLog, "", "utf8");
    const failRestartRes = await runStartAndVerify({
      wasActive: "1",
      localBuilt: "1",
      failRestart: "1",
    });
    assert.notEqual(failRestartRes.status, 0);
    assert.ok(failRestartRes.stderr.includes("fake-journal-tail"));
    assert.ok(failRestartRes.stderr.includes("Failed to restart thermite.service."));
    const failLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.ok(failLines.includes("journalctl -u thermite.service -n 40 --no-pager"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup.sh write_stack_env_file sets explicit THERMITE_PUBLIC_URL, preserves .env overrides/custom keys, and applies env overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-setup-env-test-"));
  const homeDir = join(dir, "thermite-home");
  const envFile = join(homeDir, ".env");
  await mkdir(homeDir, { recursive: true });

  const cleanBaseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanBaseEnv.THERMITE_PUBLIC_URL;
  delete cleanBaseEnv.THERMITE_CONTROL_BIND;
  delete cleanBaseEnv.THERMITE_PORT;
  delete cleanBaseEnv.THERMITE_VERSION;
  delete cleanBaseEnv.THERMITE_IMAGE_REPO;

  const runWriteStackEnv = (extraEnv?: NodeJS.ProcessEnv) =>
    runCmd(
      "bash",
      ["-c", 'source "$1"; write_stack_env_file 1042 1043', "_", repoFile("setup.sh")],
      {
        env: {
          ...cleanBaseEnv,
          THERMITE_HOME: homeDir,
          ...extraEnv,
        },
      },
    );

  try {
    // 1. Fresh .env writes explicit empty THERMITE_PUBLIC_URL= (never ${...}), generated PG password, UID/GID, mode 0600.
    const freshRes = await runWriteStackEnv();
    assert.equal(freshRes.status, 0, freshRes.stderr);
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);
    const freshContent = await readFile(envFile, "utf8");
    assert.match(
      freshContent,
      /^THERMITE_IMAGE=ghcr\.io\/iammrduncan\/thermite:v1\.0\.0-alpha\.4$/m,
    );
    assert.match(freshContent, /^THERMITE_PORT=8800$/m);
    assert.match(freshContent, /^THERMITE_NATS_BIND=127\.0\.0\.1:4222$/m);
    assert.match(freshContent, /^THERMITE_UID=1042$/m);
    assert.match(freshContent, /^THERMITE_GID=1043$/m);
    assert.match(freshContent, /^THERMITE_PUBLIC_URL=$/m);
    assert.equal(freshContent.includes("${"), false, `.env must never contain literal \${...}`);
    assert.equal(
      /^THERMITE_CONTROL_BIND=/m.test(freshContent),
      false,
      "fresh .env without THERMITE_CONTROL_BIND should omit THERMITE_CONTROL_BIND",
    );
    const pgMatch = /^THERMITE_PG_PASSWORD=([0-9a-f]{48})$/m.exec(freshContent);
    assert.ok(pgMatch?.[1], "expected 48-hex-char generated THERMITE_PG_PASSWORD");
    const generatedPgPass = pgMatch[1];

    // 2. Re-running preserves existing PG password, THERMITE_CONTROL_BIND, THERMITE_PUBLIC_URL, and custom operator keys.
    await writeFile(
      envFile,
      [
        "# Operator customizations",
        "THERMITE_IMAGE=ghcr.io/iammrduncan/thermite:v0.9.9",
        "THERMITE_PORT=8800",
        "THERMITE_NATS_BIND=127.0.0.1:4222",
        `THERMITE_PG_PASSWORD=${generatedPgPass}`,
        "THERMITE_UID=1042",
        "THERMITE_GID=1043",
        "THERMITE_PUBLIC_URL=https://control.example",
        "THERMITE_CONTROL_BIND=0.0.0.0",
        "THERMITE_NO_AUTH_LOOPBACK=1",
        "THERMITE_CUSTOM_ARG=foo=bar",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const preserveRes = await runWriteStackEnv();
    assert.equal(preserveRes.status, 0, preserveRes.stderr);
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);
    const preservedContent = await readFile(envFile, "utf8");
    assert.match(preservedContent, new RegExp(`^THERMITE_PG_PASSWORD=${generatedPgPass}$`, "m"));
    assert.match(preservedContent, /^THERMITE_PUBLIC_URL=https:\/\/control\.example$/m);
    assert.match(preservedContent, /^THERMITE_CONTROL_BIND=0\.0\.0\.0$/m);
    assert.match(preservedContent, /^THERMITE_NO_AUTH_LOOPBACK=1$/m);
    assert.match(preservedContent, /^THERMITE_CUSTOM_ARG=foo=bar$/m);
    assert.equal(
      preservedContent.match(/^THERMITE_PUBLIC_URL=/gm)?.length,
      1,
      "THERMITE_PUBLIC_URL must not be duplicated",
    );
    assert.equal(
      preservedContent.match(/^THERMITE_CONTROL_BIND=/gm)?.length,
      1,
      "THERMITE_CONTROL_BIND must not be duplicated",
    );

    // 3. Explicit env overrides update THERMITE_PUBLIC_URL and THERMITE_CONTROL_BIND while preserving PG password and custom keys.
    const overrideRes = await runWriteStackEnv({
      THERMITE_PUBLIC_URL: "https://new.example",
      THERMITE_CONTROL_BIND: "127.0.0.1",
    });
    assert.equal(overrideRes.status, 0, overrideRes.stderr);
    const overriddenContent = await readFile(envFile, "utf8");
    assert.match(overriddenContent, new RegExp(`^THERMITE_PG_PASSWORD=${generatedPgPass}$`, "m"));
    assert.match(overriddenContent, /^THERMITE_PUBLIC_URL=https:\/\/new\.example$/m);
    assert.match(overriddenContent, /^THERMITE_CONTROL_BIND=127\.0\.0\.1$/m);
    assert.match(overriddenContent, /^THERMITE_NO_AUTH_LOOPBACK=1$/m);
    assert.match(overriddenContent, /^THERMITE_CUSTOM_ARG=foo=bar$/m);

    // Explicit empty THERMITE_PUBLIC_URL="" clears the saved URL cleanly (set-vs-unset via ${VAR+x}).
    const clearUrlRes = await runWriteStackEnv({
      THERMITE_PUBLIC_URL: "",
      THERMITE_CONTROL_BIND: "0.0.0.0",
    });
    assert.equal(clearUrlRes.status, 0, clearUrlRes.stderr);
    const clearedContent = await readFile(envFile, "utf8");
    assert.match(clearedContent, new RegExp(`^THERMITE_PG_PASSWORD=${generatedPgPass}$`, "m"));
    assert.match(clearedContent, /^THERMITE_PUBLIC_URL=$/m);
    assert.match(clearedContent, /^THERMITE_CONTROL_BIND=0\.0\.0\.0$/m);
    assert.match(clearedContent, /^THERMITE_NO_AUTH_LOOPBACK=1$/m);

    // 4. Symlinked .env target is refused without mutating the target.
    const secretTarget = join(dir, "untouched.txt");
    await writeFile(secretTarget, "original-secret\n", "utf8");
    await rm(envFile);
    await symlink(secretTarget, envFile);
    const symlinkRes = await runWriteStackEnv();
    assert.notEqual(symlinkRes.status, 0);
    assert.match(symlinkRes.stderr, /symlink/i);
    assert.equal(await readFile(secretTarget, "utf8"), "original-secret\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy/thermite mint-local-token and apply enroll-local-runner (unconstrained, constrained, and injection rejections)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-enroll-apply-test-"));
  const homeDir = join(dir, "thermite-home");
  const dataDir = join(dir, "thermite-data");
  const runnerDataDir = join(dir, "thermite-runner");
  const etcDir = join(dir, "thermite-etc");
  const systemdDir = join(dir, "systemd");
  const fakeBinDir = join(dir, "fake-bin");
  const cliLog = join(dir, "cli.log");
  const joinTmpLog = join(dir, "join-tmp.log");
  const sysctlLog = join(dir, "systemctl.log");
  const composeLog = join(dir, "compose.log");

  await mkdir(homeDir, { recursive: true });
  await mkdir(join(dataDir, "control", "requests"), { recursive: true });
  await mkdir(join(dataDir, "control", "receipts"), { recursive: true });
  await mkdir(join(dataDir, "data"), { recursive: true });
  await mkdir(runnerDataDir, { recursive: true });
  await mkdir(etcDir, { recursive: true });
  await mkdir(systemdDir, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });

  await writeFile(join(homeDir, "compose.yaml"), "name: thermite\nservices: {}\n", "utf8");
  await writeFile(
    join(homeDir, ".env"),
    "THERMITE_IMAGE=ghcr.io/iammrduncan/thermite:v1.0.0\nTHERMITE_PORT=8891\n",
    "utf8",
  );

  // Fake CLI entry invoked via `deploy/thermite` passthrough for `join` and `detect-devices`.
  const fakeCliEntry = join(dir, "fake-cli.ts");
  await writeFile(
    fakeCliEntry,
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "detect-devices") {
  process.stdout.write(JSON.stringify({
    hostname: "test-host",
    platform: "linux",
    arch: "x64",
    detectedAt: "2026-12-02T00:00:00.000Z",
    wallMode: "host",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "Test CPU (8 cores)", memoryBytes: 17179869184, capabilities: ["cpu", "x64"] },
      { id: "cuda-0", kind: "cuda", name: "Test GPU", memoryBytes: 25769803776, capabilities: ["cuda", "gpu"] }
    ]
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "join") {
  const tmpDir = process.env.TMPDIR ?? "";
  appendFileSync(${JSON.stringify(joinTmpLog)}, tmpDir + "\\n");
  if (tmpDir) {
    mkdirSync(join(tmpDir, "thermite-wall-stale-probe"), { recursive: true });
    writeFileSync(join(tmpDir, "thermite-wall-stale-probe", "probe.txt"), "stale\\n");
  }
  const cfgIdx = args.indexOf("--config-dir");
  const wallIdx = args.indexOf("--wall");
  const wallMode = wallIdx >= 0 ? args[wallIdx + 1] : "host";
  if (cfgIdx >= 0 && args[cfgIdx + 1]) {
    mkdirSync(args[cfgIdx + 1], { recursive: true });
    writeFileSync(
      join(args[cfgIdx + 1], "runner.json"),
      JSON.stringify({
        machineId: "m_local_1",
        wallPlugin: wallMode === "container" ? "wall-container" : "wall-host",
      }) + "\\n",
    );
  }
  process.exit(0);
}
process.exit(1);
`,
    "utf8",
  );

  const fakeSystemctl = join(fakeBinDir, "systemctl");
  await writeFile(
    fakeSystemctl,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${sysctlLog}"
exit 0
`,
    "utf8",
  );
  await chmod(fakeSystemctl, 0o755);

  const fakeCompose = join(fakeBinDir, "docker");
  await writeFile(
    fakeCompose,
    `#!/usr/bin/env bash
if [[ "\${1:-}" == "info" ]]; then
  [[ "\${FAKE_DOCKER_INFO_OK:-0}" == "1" ]] && exit 0 || exit 1
fi
printf '%s\\n' "$*" >> "${composeLog}"
if [[ "$*" == *"--mint-local-join-token"* ]]; then
  printf '%s\\n' "\${FAKE_MINTED_TOKEN:-thm_join_minted_valid_123456}"
  exit 0
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakeCompose, 0o755);

  const fakePodman = join(fakeBinDir, "podman");
  await writeFile(fakePodman, "#!/usr/bin/env bash\nexit 1\n", "utf8");
  await chmod(fakePodman, 0o755);

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
    THERMITE_HOME: homeDir,
    THERMITE_DATA: dataDir,
    THERMITE_RUNNER_DATA: runnerDataDir,
    THERMITE_ETC: etcDir,
    THERMITE_SYSTEMD_DIR: systemdDir,
    THERMITE_CLI_ENTRY: fakeCliEntry,
    THERMITE_COMPOSE_BIN: fakeCompose,
  };

  const runThermite = (args: readonly string[], extraEnv?: NodeJS.ProcessEnv) =>
    runCmd(repoFile("deploy/thermite"), args, { env: { ...baseEnv, ...extraEnv } });

  try {
    // 1. mint-local-token outputs valid token and rejects malformed output.
    const mintOk = await runThermite(["mint-local-token"]);
    assert.equal(mintOk.status, 0, mintOk.stderr);
    assert.equal(mintOk.stdout.trim(), "thm_join_minted_valid_123456");
    const composeCalled = await readFile(composeLog, "utf8");
    assert.ok(composeCalled.includes("exec -T control"));
    assert.ok(composeCalled.includes("packages/control/src/bin.ts --mint-local-join-token"));

    const mintBad = await runThermite(["mint-local-token"], {
      FAKE_MINTED_TOKEN: "not_a_valid_token;id",
    });
    assert.notEqual(mintBad.status, 0);

    const reqDir = join(dataDir, "control", "requests");
    const rcptDir = join(dataDir, "control", "receipts");

    // 2. Valid unconstrained enroll-local-runner (devices omitted): omits --devices, writes local-host.json + constraints, restarts runner without enable.
    const secretTok1 = "thm_join_unconstrained_tok_12345";
    await writeFile(
      join(reqDir, "01-unconstrained.json"),
      JSON.stringify({ action: "enroll-local-runner", token: secretTok1 }),
      "utf8",
    );
    const res1 = await runThermite(["apply"]);
    assert.equal(res1.status, 0, res1.stderr);

    const cliLines1 = (await readFile(cliLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(cliLines1[0], [
      "join",
      "http://127.0.0.1:8891",
      "--token",
      secretTok1,
      "--config-dir",
      runnerDataDir,
      "--wall",
      "host",
      "--skip-service",
    ]);
    assert.deepEqual(cliLines1[1], ["detect-devices", "--json"]);

    const sysctlLines1 = (await readFile(sysctlLog, "utf8")).trim().split("\n");
    assert.deepEqual(sysctlLines1, ["restart thermite-runner.service"]);
    assert.equal(
      sysctlLines1.some((l) => l.includes("enable")),
      false,
      "apply must NEVER run systemctl enable under ProtectSystem=strict",
    );

    const rcpt1Raw = await readFile(join(rcptDir, "01-unconstrained.receipt.json"), "utf8");
    assert.equal(rcpt1Raw.includes(secretTok1), false, "receipt must never leak join token");
    assert.equal((JSON.parse(rcpt1Raw) as { status: string }).status, "ok");

    const localHost1 = JSON.parse(
      await readFile(join(dataDir, "data", "local-host.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(localHost1.hostname, "test-host");
    assert.equal(localHost1.machineId, "m_local_1");
    assert.equal(localHost1.wallMode, "host");
    assert.equal(Object.hasOwn(localHost1, "allowedDevices"), false);
    assert.equal((await stat(join(dataDir, "data", "local-host.json"))).mode & 0o777, 0o644);
    assert.equal((await stat(join(runnerDataDir, "tmp"))).mode & 0o777, 0o700);
    assert.equal((await readFile(joinTmpLog, "utf8")).trim(), join(runnerDataDir, "tmp"));
    assert.equal(
      existsSync(join(runnerDataDir, "tmp", "thermite-wall-stale-probe")),
      false,
      "stale thermite-wall-* probe dirs inside runner tmp must be cleaned after join",
    );
    const constraints1 = JSON.parse(
      await readFile(join(dataDir, "data", "local-host-constraints.json"), "utf8"),
    ) as { allowedDevices: string[] | null };
    assert.equal(constraints1.allowedDevices, null);

    // 3. Valid constrained enroll-local-runner with array devices + custom name + container wall.
    await writeFile(cliLog, "", "utf8");
    await writeFile(sysctlLog, "", "utf8");
    const secretTok2 = "thm_join_constrained_tok_67890";
    await writeFile(
      join(reqDir, "02-constrained.json"),
      JSON.stringify({
        action: "enroll-local-runner",
        token: secretTok2,
        name: "workstation-1",
        devices: ["cpu-0"],
        wall: "container",
      }),
      "utf8",
    );
    const res2 = await runThermite(["apply"]);
    assert.equal(res2.status, 0, res2.stderr);

    const cliLines2 = (await readFile(cliLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(cliLines2[0], [
      "join",
      "http://127.0.0.1:8891",
      "--token",
      secretTok2,
      "--config-dir",
      runnerDataDir,
      "--wall",
      "container",
      "--skip-service",
      "--name",
      "workstation-1",
      "--devices",
      "cpu-0",
    ]);
    const localHost2 = JSON.parse(
      await readFile(join(dataDir, "data", "local-host.json"), "utf8"),
    ) as { allowedDevices?: string[]; machineId?: string; wallMode?: string };
    assert.deepEqual(localHost2.allowedDevices, ["cpu-0"]);
    assert.equal(localHost2.machineId, "m_local_1");
    assert.equal(localHost2.wallMode, "container");
    const constraints2 = JSON.parse(
      await readFile(join(dataDir, "data", "local-host-constraints.json"), "utf8"),
    ) as { allowedDevices: string[] | null };
    assert.deepEqual(constraints2.allowedDevices, ["cpu-0"]);
    const rcpt2 = JSON.parse(
      await readFile(join(rcptDir, "02-constrained.receipt.json"), "utf8"),
    ) as { status: string; detail: string };
    assert.equal(rcpt2.status, "ok");
    assert.ok(rcpt2.detail.includes("cpu-0"));

    // 4. Rejection of bad token, shell-injected name, bad devices, and bad wall with ZERO execution.
    await writeFile(cliLog, "", "utf8");
    await writeFile(sysctlLog, "", "utf8");
    const pwnMarker = join(dir, "enroll-pwned");
    const badCases: Record<string, unknown> = {
      "10-missing-tok": { action: "enroll-local-runner" },
      "11-bad-tok": { action: "enroll-local-runner", token: "not_a_join_token_12345" },
      "12-inject-tok": {
        action: "enroll-local-runner",
        token: `thm_join_12345678; touch ${pwnMarker}`,
      },
      "13-inject-name": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        name: `host; touch ${pwnMarker}`,
      },
      "14-empty-name": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        name: "",
      },
      "15-inject-devices": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        devices: `cpu-0; touch ${pwnMarker}`,
      },
      "16-bad-dev-arr": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        devices: ["cpu-0", "$(id)"],
      },
      "17-bad-wall": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        wall: "root-shell",
      },
      "18-nonstring-devices": {
        action: "enroll-local-runner",
        token: "thm_join_valid_token_123456",
        devices: 42,
      },
    };
    for (const [id, payload] of Object.entries(badCases)) {
      await writeFile(join(reqDir, `${id}.json`), JSON.stringify(payload), "utf8");
    }

    const resBad = await runThermite(["apply"]);
    assert.notEqual(resBad.status, 0);
    assert.equal(existsSync(pwnMarker), false, "Injected payload must never execute");
    assert.equal(await readFile(cliLog, "utf8"), "", "Rejected requests must never invoke CLI");
    assert.equal(
      await readFile(sysctlLog, "utf8"),
      "",
      "Rejected requests must never invoke systemctl",
    );
    assert.deepEqual(await readdir(reqDir), []);
    for (const id of Object.keys(badCases)) {
      const r = JSON.parse(await readFile(join(rcptDir, `${id}.receipt.json`), "utf8")) as {
        status: string;
      };
      assert.equal(r.status, "rejected", `Expected rejected receipt for ${id}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup.sh probes detect-devices into local-host.json and auto-enrolls local runner via mint-local-token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-setup-local-runner-test-"));
  const dataDir = join(dir, "thermite-data");
  const runnerDataDir = join(dir, "thermite-runner");
  const etcDir = join(dir, "thermite-etc");
  const systemdDir = join(dir, "systemd");
  const fakeBinDir = join(dir, "bin");
  const actionLog = join(dir, "actions.log");
  await mkdir(join(dataDir, "data"), { recursive: true });
  await mkdir(runnerDataDir, { recursive: true });
  await mkdir(etcDir, { recursive: true });
  await mkdir(systemdDir, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });

  const fakeThermite = join(fakeBinDir, "thermite");
  await writeFile(
    fakeThermite,
    `#!/usr/bin/env bash
printf 'thermite %s\\n' "$*" >> "${actionLog}"
if [[ "\${1:-}" == "detect-devices" ]]; then
  cat <<'JSON'
{"hostname":"setup-box","platform":"linux","arch":"x64","detectedAt":"2026-12-02T00:00:00.000Z","wallMode":"host","devices":[{"id":"cpu-0","kind":"cpu","name":"Demo CPU (4 cores)","memoryBytes":8589934592}]}
JSON
  exit 0
fi
if [[ "\${1:-}" == "mint-local-token" ]]; then
  if [[ "\${FAKE_FAIL_MINT:-0}" == "1" ]]; then
    printf 'control container not ready for token mint\\n' >&2
    exit 1
  fi
  printf 'thm_join_auto_minted_123456\\n'
  exit 0
fi
if [[ "\${1:-}" == "join" ]]; then
  if [[ "\${FAKE_FAIL_JOIN:-0}" == "1" ]]; then
    mkdir -p "${runnerDataDir}"
    printf 'SU_PARTIAL_SEED\\n' > "${runnerDataDir}/runner.nk"
    printf 'join error: preflight rejected token thm_join_auto_minted_123456\\n' >&2
    exit 1
  fi
  if [[ -e "${runnerDataDir}/runner.nk" ]]; then
    printf 'stale runner.nk should have been cleared before join\\n' >&2
    exit 1
  fi
  mkdir -p "${runnerDataDir}"
  printf 'SU_FRESH_SEED\\n' > "${runnerDataDir}/runner.nk"
  printf '{"machineId":"m_auto_1"}\\n' > "${runnerDataDir}/runner.json"
  exit 0
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakeThermite, 0o755);

  for (const engine of ["podman", "docker"]) {
    const stub = join(fakeBinDir, engine);
    await writeFile(stub, "#!/usr/bin/env bash\nexit 1\n", "utf8");
    await chmod(stub, 0o755);
  }

  const fakeSystemctl = join(fakeBinDir, "systemctl");
  await writeFile(
    fakeSystemctl,
    `#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "${actionLog}"
if [[ "\${1:-}" == "is-active" ]]; then
  if [[ "$*" == *"thermite-runner.service"* ]]; then
    if [[ "\${FAKE_RUNNER_ACTIVE:-1}" == "1" ]]; then
      exit 0
    fi
    exit 3
  fi
  exit 1
fi
exit 0
`,
    "utf8",
  );
  await chmod(fakeSystemctl, 0o755);

  const fakeJournalctl = join(fakeBinDir, "journalctl");
  await writeFile(
    fakeJournalctl,
    `#!/usr/bin/env bash
printf 'journalctl %s\\n' "$*" >> "${actionLog}"
printf 'fake-runner-journal-line: runner crashed on startup\\n'
exit 0
`,
    "utf8",
  );
  await chmod(fakeJournalctl, 0o755);

  const fakeCurl = join(fakeBinDir, "curl");
  await writeFile(fakeCurl, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  await chmod(fakeCurl, 0o755);

  const envBase: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
    THERMITE_DATA: dataDir,
    THERMITE_RUNNER_DATA: runnerDataDir,
    THERMITE_ETC: etcDir,
    THERMITE_SYSTEMD_DIR: systemdDir,
    THERMITE_BIN_LINK: fakeThermite,
    THERMITE_PORT: "8812",
    THERMITE_RUNNER_VERIFY_INTERVAL: "0.01",
  };
  delete envBase.THERMITE_LOCAL_JOIN_TOKEN;
  delete envBase.THERMITE_LOCAL_WALL;

  try {
    // 1. probe_local_host_devices writes 0644 local-host.json and logs detected device summary.
    const probeRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; probe_local_host_devices', "_", repoFile("setup.sh")],
      { env: envBase },
    );
    assert.equal(probeRes.status, 0, probeRes.stderr);
    assert.ok(
      probeRes.stdout.includes("detected local host devices: cpu-0 (cpu: Demo CPU (4 cores))"),
    );
    const localHostPath = join(dataDir, "data", "local-host.json");
    assert.equal((await stat(localHostPath)).mode & 0o777, 0o644);
    const localHost = JSON.parse(await readFile(localHostPath, "utf8")) as {
      hostname: string;
      devices: Array<{ id: string }>;
    };
    assert.equal(localHost.hostname, "setup-box");
    assert.deepEqual(
      localHost.devices.map((d) => d.id),
      ["cpu-0"],
    );

    // 2. start_and_verify with NO_RUNNER=0 and stale runner.nk (no runner.json) clears stale key, auto-mints token, joins unconstrained, and verifies active service.
    await writeFile(join(runnerDataDir, "runner.nk"), "STALE_KEY\n", { mode: 0o400 });
    await writeFile(actionLog, "", "utf8");
    const autoRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: envBase },
    );
    assert.equal(autoRes.status, 0, autoRes.stderr);
    assert.ok(
      autoRes.stdout.includes(
        "local host runner enrolled and started (thermite-runner.service; wall=host, user=thermite-runner)",
      ),
    );
    const autoLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.ok(autoLines.includes("systemctl enable thermite-runner.service"));
    assert.ok(autoLines.includes("thermite mint-local-token"));
    assert.ok(
      autoLines.includes(
        `thermite join http://127.0.0.1:8812 --token thm_join_auto_minted_123456 --config-dir ${runnerDataDir} --wall host --skip-service`,
      ),
    );
    assert.ok(autoLines.includes("thermite upgrade-local-runner --sync-unit host"));
    assert.equal(
      autoLines.some((l) => l.includes("--devices")),
      false,
      "setup.sh auto-enrollment must be unconstrained by default",
    );
    assert.ok(autoLines.includes("systemctl enable --now thermite-runner.service"));
    assert.ok(autoLines.includes("systemctl is-active --quiet thermite-runner.service"));

    // 3. Re-running start_and_verify when runner.json already exists restarts thermite-runner.service and verifies active without minting/joining again.
    await writeFile(actionLog, "", "utf8");
    const existingRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: envBase },
    );
    assert.equal(existingRes.status, 0, existingRes.stderr);
    assert.ok(existingRes.stdout.includes("local host runner started (thermite-runner.service)"));
    const existingLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.ok(existingLines.includes("systemctl enable thermite-runner.service"));
    assert.ok(existingLines.includes("systemctl restart thermite-runner.service"));
    assert.ok(existingLines.includes("systemctl is-active --quiet thermite-runner.service"));
    assert.equal(existingLines.includes("thermite mint-local-token"), false);
    assert.equal(
      existingLines.some((l) => l.startsWith("thermite join ")),
      false,
    );

    // 3b. When thermite-runner.service fails to stay active after restart, polls 5 times, warns, and prints journalctl tail.
    await writeFile(actionLog, "", "utf8");
    const inactiveRestartRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: { ...envBase, FAKE_RUNNER_ACTIVE: "0" } },
    );
    assert.equal(inactiveRestartRes.status, 0, inactiveRestartRes.stderr);
    assert.match(inactiveRestartRes.stdout, /\[warn\].*failed to stay active/);
    assert.ok(inactiveRestartRes.stderr.includes("fake-runner-journal-line"));
    const inactiveRestartLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.equal(
      inactiveRestartLines.filter(
        (l) => l === "systemctl is-active --quiet thermite-runner.service",
      ).length,
      5,
    );
    assert.ok(
      inactiveRestartLines.includes("journalctl -u thermite-runner.service -n 20 --no-pager"),
    );

    // 4. Non-fatal fallback when mint-local-token fails logs a clear warning + stderr detail instead of failing setup.sh.
    await rm(join(runnerDataDir, "runner.json"), { force: true });
    await rm(join(runnerDataDir, "runner.nk"), { force: true });
    await writeFile(actionLog, "", "utf8");
    const fallbackRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: { ...envBase, FAKE_FAIL_MINT: "1" } },
    );
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    assert.match(fallbackRes.stdout, /\[warn\].*Setup or Compute/);
    assert.ok(fallbackRes.stderr.includes("control container not ready for token mint"));

    // 5. Failed thermite join logs warning + captured stderr with join token redacted and cleans partial runner.nk.
    await writeFile(actionLog, "", "utf8");
    const failJoinRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: { ...envBase, FAKE_FAIL_JOIN: "1" } },
    );
    assert.equal(failJoinRes.status, 0, failJoinRes.stderr);
    assert.match(failJoinRes.stdout, /\[warn\].*auto-enrollment failed/);
    assert.ok(failJoinRes.stderr.includes("join error: preflight rejected token [redacted]"));
    assert.equal(
      failJoinRes.stderr.includes("thm_join_auto_minted_123456"),
      false,
      "join token must be redacted from failure output",
    );
    assert.equal(
      existsSync(join(runnerDataDir, "runner.nk")),
      false,
      "partial runner.nk must be cleaned up when join fails without writing runner.json",
    );

    // 6. Fresh enrollment where thermite-runner.service fails to stay active prints journalctl -n 20 warning.
    await writeFile(actionLog, "", "utf8");
    const inactiveEnrollRes = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: { ...envBase, FAKE_RUNNER_ACTIVE: "0" } },
    );
    assert.equal(inactiveEnrollRes.status, 0, inactiveEnrollRes.stderr);
    assert.match(inactiveEnrollRes.stdout, /\[warn\].*failed to stay active/);
    assert.ok(inactiveEnrollRes.stderr.includes("fake-runner-journal-line"));
    const inactiveEnrollLines = (await readFile(actionLog, "utf8")).trim().split("\n");
    assert.equal(
      inactiveEnrollLines.filter((l) => l === "systemctl is-active --quiet thermite-runner.service")
        .length,
      5,
    );
    assert.ok(
      inactiveEnrollLines.includes("journalctl -u thermite-runner.service -n 20 --no-pager"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("join.sh Linux --wall container auto-installs podman, generates NVIDIA CDI spec, and pre-pulls wall image", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux-only container wall bootstrap test");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-podman-"));
  const fakeBin = join(dir, "bin");
  const actionLog = join(dir, "actions.log");
  const cdiPath = join(dir, "cdi", "nvidia.yaml");
  const fakeCli = join(dir, "fake-thermite");
  await mkdir(fakeBin, { recursive: true });

  // Fake id returns 0 (root) for root auto-install path, or 1000 when FAKE_UID=1000.
  await writeFile(
    join(fakeBin, "id"),
    `#!/bin/sh\nif [ "\${1:-}" = "-u" ]; then printf "%s\\n" "\${FAKE_UID:-0}"; else exec /usr/bin/id "$@"; fi\n`,
    "utf8",
  );
  await writeFile(
    join(fakeBin, "apt-get"),
    `#!/bin/sh\nprintf 'apt-get %s\\n' "$*" >> "${actionLog}"\nfor a in "$@"; do\n  if [ "$a" = "podman" ]; then\n    cat > "${fakeBin}/podman" <<'P'\n#!/bin/sh\nprintf 'podman %s\\n' "$*" >> "${actionLog}"\nif [ "$1" = "image" ] && [ "$2" = "inspect" ]; then exit 1; fi\nexit 0\nP\n    chmod 0755 "${fakeBin}/podman"\n  elif [ "$a" = "git" ]; then\n    cat > "${fakeBin}/git" <<'G'\n#!/bin/sh\nprintf 'git version 2.47.0\\n'\nexit 0\nG\n    chmod 0755 "${fakeBin}/git"\n  fi\ndone\nexit 0\n`,
    "utf8",
  );
  await writeFile(
    join(fakeBin, "nvidia-ctk"),
    `#!/bin/sh\nprintf 'nvidia-ctk %s\\n' "$*" >> "${actionLog}"\nfor a in "$@"; do\n  case "$a" in --output=*) printf 'cdiVersion: 0.5.0\\n' > "\${a#--output=}" ;; esac\ndone\nexit 0\n`,
    "utf8",
  );
  await writeFile(
    fakeCli,
    `#!/bin/sh\nprintf 'thermite %s\\n' "$*" >> "${actionLog}"\nexit 0\n`,
    "utf8",
  );
  for (const f of ["id", "apt-get", "nvidia-ctk"]) await chmod(join(fakeBin, f), 0o755);
  await chmod(fakeCli, 0o755);

  // Build isolated PATH with only standard utils + node (no real podman/docker).
  const shimDir = join(dir, "shim");
  await mkdir(shimDir, { recursive: true });
  for (const cmd of [
    "sh",
    "uname",
    "dirname",
    "basename",
    "mkdir",
    "rm",
    "mv",
    "cat",
    "chmod",
    "ln",
    "sed",
    "tr",
    "awk",
    "mktemp",
    "hostname",
  ]) {
    const found = await runCmd("sh", ["-c", `command -v ${cmd}`]);
    if (found.status === 0 && found.stdout.trim()) {
      await runCmd("ln", ["-sf", found.stdout.trim(), join(shimDir, cmd)]);
    }
  }
  await runCmd("ln", ["-sf", process.execPath, join(shimDir, "node")]);

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBin}:${shimDir}`,
    THERMITE_BIN: fakeCli,
    THERMITE_CDI_OUTPUT: cdiPath,
  };

  try {
    // 1. Dry-run as root shows container engine auto-install + CDI + image pull in Join plan.
    const dryRoot = await runCmd(
      "sh",
      [repoFile("join.sh"), "--pair", "thm_pair_v1_podman_dry", "--wall", "container", "--dry-run"],
      { env: baseEnv },
    );
    assert.equal(dryRoot.status, 0, dryRoot.stderr);
    assert.ok(dryRoot.stdout.includes("Git: install git via apt-get"));
    assert.ok(dryRoot.stdout.includes("Container engine: install podman via apt-get"));
    assert.ok(dryRoot.stdout.includes("nvidia-ctk"));
    assert.ok(dryRoot.stdout.includes("docker.io/library/alpine:3.20"));

    // 2. Non-root without podman/docker refuses cleanly BEFORE calling thermite join (zero silent sudo).
    const nonRoot = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_podman_nonroot",
        "--wall",
        "container",
        "--config-dir",
        join(dir, "cfg-nonroot"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "1000" } },
    );
    assert.notEqual(nonRoot.status, 0);
    assert.match(nonRoot.stderr, /Re-run with sudo.*--wall host/);
    assert.equal(existsSync(actionLog), false);

    // 3. Root with --yes installs podman, generates CDI spec, pre-pulls alpine, and runs thermite join!
    const rootOk = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_podman_ok",
        "--wall",
        "container",
        "--config-dir",
        join(dir, "cfg-root"),
        "--yes",
      ],
      { env: baseEnv },
    );
    assert.equal(rootOk.status, 0, rootOk.stderr);
    const log = await readFile(actionLog, "utf8");
    assert.ok(log.includes("apt-get install -y -qq podman"), log);
    assert.ok(log.includes("apt-get install -y -qq git"), log);
    assert.ok(log.includes(`nvidia-ctk cdi generate --output=${cdiPath}`), log);
    assert.ok(log.includes("podman pull docker.io/library/alpine:3.20"), log);
    assert.ok(log.includes("thermite join --pair thm_pair_v1_podman_ok --wall container"), log);
    assert.equal(existsSync(cdiPath), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deploy/thermite includes templates, system, explorer, analytics, and dashboards in container fallback CLI passthrough groups", async () => {
  const script = await readFile(repoFile("deploy/thermite"), "utf8");
  for (const grp of ["templates", "system", "explorer", "analytics", "dashboards"]) {
    assert.match(
      script,
      new RegExp(
        `is_container_fallback_command\\(\\)\\s*\\{[\\s\\S]*\\|${grp}\\|[\\s\\S]*return 0`,
      ),
      `deploy/thermite must list ${grp} in is_container_fallback_command`,
    );
  }

  // Also verify shell evaluation of is_container_fallback_command for all new groups.
  const fnMatch = script.match(/is_container_fallback_command\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch?.[0], "is_container_fallback_command definition must exist");
  const checkGroups = await runCmd("bash", [
    "-c",
    `${fnMatch[0]}\nis_container_fallback_command system && is_container_fallback_command templates && is_container_fallback_command explorer && is_container_fallback_command analytics && is_container_fallback_command dashboards && ! is_container_fallback_command nonexistent_cmd`,
  ]);
  assert.equal(checkGroups.status, 0, checkGroups.stderr);
});

test("Track A (A3/A7): deploy/compose.yaml default 49160/udp mux, setup.sh THERMITE_HOST_LAN_IP, and join.sh CLI version-drift / --refresh-cli / --device-plugin dry-run", async () => {
  const compose = await readFile(repoFile("deploy/compose.yaml"), "utf8");
  assert.match(
    compose,
    /"\$\{THERMITE_P2P_UDP_BIND:-0\.0\.0\.0\}:\$\{THERMITE_P2P_UDP_PORT:-49160\}:49160\/udp"/,
  );
  assert.match(compose, /THERMITE_P2P_UDP_PORT:\s*"49160"/);
  assert.match(compose, /THERMITE_P2P_UDP_PUBLIC_PORT:\s*"\$\{THERMITE_P2P_UDP_PORT:-49160\}"/);
  assert.match(compose, /THERMITE_HOST_LAN_IP:\s*"\$\{THERMITE_HOST_LAN_IP\}"/);

  const setupSh = await readFile(repoFile("setup.sh"), "utf8");
  assert.match(setupSh, /detect_host_lan_ip\(\)/);
  assert.match(setupSh, /THERMITE_HOST_LAN_IP=/);

  const dir = await mkdtemp(join(tmpdir(), "thermite-track-a-join-"));
  try {
    const appDir = join(dir, "app");
    const binDir = join(dir, "bin");
    await mkdir(join(appDir, "packages", "runner"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(appDir, "packages", "runner", "package.json"),
      JSON.stringify({ name: "@thermite/runner", version: "1.0.0-alpha.0" }),
      "utf8",
    );
    const fakeBin = join(binDir, "thermite");
    await writeFile(fakeBin, `#!/bin/sh\nexec node '${appDir}/packages/cli/src/bin.ts' "$@"\n`, {
      mode: 0o755,
    });

    // Version mismatch detected in --dry-run without executing the CLI
    const drift = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "https://control.example",
        "--token",
        "thm_join_drift",
        "--version",
        "v1.0.0-alpha.4",
        "--device-plugin",
        "device-rocm",
        "--dry-run",
      ],
      { env: { ...process.env, THERMITE_BIN: fakeBin, THERMITE_RUNNER_APP_DIR: appDir } },
    );
    assert.equal(drift.status, 0, drift.stderr);
    assert.match(drift.stdout, /installed v1\.0\.0-alpha\.0, requested v1\.0\.0-alpha\.4/);
    assert.match(drift.stdout, /--refresh-cli/);
    assert.match(drift.stdout, /--device-plugin device-rocm/);

    // --refresh-cli overrides reusing existing CLI
    const refresh = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "https://control.example",
        "--token",
        "thm_join_refresh",
        "--version",
        "v1.0.0-alpha.4",
        "--refresh-cli",
        "--dry-run",
      ],
      { env: { ...process.env, THERMITE_BIN: fakeBin, THERMITE_RUNNER_APP_DIR: appDir } },
    );
    assert.equal(refresh.status, 0, refresh.stderr);
    assert.match(refresh.stdout, /refresh bundle from.*--refresh-cli/);

    // Invalid --device-plugin slug rejected cleanly
    const badSlug = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "https://control.example",
        "--token",
        "thm_join_bad",
        "--device-plugin",
        "../bad",
        "--dry-run",
      ],
      { env: { ...process.env, THERMITE_BIN: fakeBin } },
    );
    assert.notEqual(badSlug.status, 0);
    assert.match(badSlug.stderr, /Invalid --device-plugin/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("join.sh automatically installs and starts thermite-runner.service on Linux when run as root", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux systemd activation test");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-systemd-"));
  const fakeBin = join(dir, "fake-bin");
  const shimDir = join(dir, "shim");
  const systemdDir = join(dir, "systemd");
  const cfgDir = join(dir, "runner-cfg");
  const actionLog = join(dir, "actions.log");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(shimDir, { recursive: true });
  await mkdir(systemdDir, { recursive: true });

  await writeFile(
    join(fakeBin, "id"),
    `#!/bin/sh
if [ "\${1:-}" = "-u" ]; then
  printf '%s\\n' "\${FAKE_UID:-0}"
  exit 0
fi
exec /usr/bin/id "$@"
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(fakeBin, "systemctl"),
    `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "${actionLog}"
if [ "\${1:-}" = "is-active" ]; then
  if [ "\${FAKE_SVC_ACTIVE:-0}" = "1" ]; then
    exit 0
  fi
  exit 3
fi
if [ "\${1:-}" = "list-unit-files" ]; then
  if [ -f "${systemdDir}/thermite-runner.service" ]; then
    printf 'thermite-runner.service enabled\\n'
  fi
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  const fakeCli = join(dir, "fake-thermite");
  await writeFile(
    fakeCli,
    `#!/bin/sh
printf 'thermite %s\\n' "$*" >> "${actionLog}"
mkdir -p -- "\${THERMITE_RUNNER_CONFIG_DIR}/service"
cat > "\${THERMITE_RUNNER_CONFIG_DIR}/service/thermite-runner.service" <<'UNIT'
[Unit]
Description=Thermite Hardware Runner
[Service]
ExecStart=/usr/local/bin/thermite runner
UNIT
exit 0
`,
    { mode: 0o755 },
  );

  for (const cmd of [
    "sh",
    "uname",
    "cat",
    "cp",
    "chmod",
    "mkdir",
    "rm",
    "dirname",
    "basename",
    "sed",
    "awk",
    "grep",
    "git",
    "hostname",
    "ln",
  ]) {
    const found = await runCmd("sh", ["-c", `command -v ${cmd}`]);
    if (found.status === 0 && found.stdout.trim()) {
      await runCmd("ln", ["-sf", found.stdout.trim(), join(shimDir, cmd)]);
    }
  }
  await runCmd("ln", ["-sf", process.execPath, join(shimDir, "node")]);

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBin}:${shimDir}`,
    THERMITE_BIN: fakeCli,
    THERMITE_SYSTEMD_DIR: systemdDir,
  };

  try {
    // 1. Dry-run as root advertises automatic unit install & start in Join plan.
    const dryRoot = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_svc_dry",
        "--wall",
        "host",
        "--config-dir",
        cfgDir,
        "--dry-run",
      ],
      { env: baseEnv },
    );
    assert.equal(dryRoot.status, 0, dryRoot.stderr);
    assert.ok(
      dryRoot.stdout.includes(`Service: install & start ${systemdDir}/thermite-runner.service`),
      dryRoot.stdout,
    );

    // 2. Fresh root join installs unit, runs daemon-reload + enable --now.
    const fresh = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_svc_fresh",
        "--wall",
        "host",
        "--config-dir",
        cfgDir,
        "--yes",
      ],
      { env: baseEnv },
    );
    assert.equal(fresh.status, 0, fresh.stderr);
    const installedUnit = join(systemdDir, "thermite-runner.service");
    assert.equal(existsSync(installedUnit), true);
    assert.equal((await stat(installedUnit)).mode & 0o777, 0o644);
    const freshLog = await readFile(actionLog, "utf8");
    assert.ok(freshLog.includes("systemctl daemon-reload"), freshLog);
    assert.ok(freshLog.includes("systemctl enable --now thermite-runner.service"), freshLog);

    // 3. Re-join while active updates unit, runs daemon-reload + restart.
    await writeFile(actionLog, "", "utf8");
    const rejoin = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_svc_rejoin",
        "--wall",
        "host",
        "--config-dir",
        cfgDir,
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_SVC_ACTIVE: "1" } },
    );
    assert.equal(rejoin.status, 0, rejoin.stderr);
    const rejoinLog = await readFile(actionLog, "utf8");
    assert.ok(rejoinLog.includes("systemctl daemon-reload"), rejoinLog);
    assert.ok(rejoinLog.includes("systemctl restart thermite-runner.service"), rejoinLog);

    // 4. Non-root does NOT install into systemdDir or call systemctl enable/restart (zero silent sudo).
    await rm(installedUnit, { force: true });
    await writeFile(actionLog, "", "utf8");
    const nonRoot = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_svc_nonroot",
        "--wall",
        "host",
        "--config-dir",
        join(dir, "runner-cfg-user"),
        "--yes",
      ],
      { env: { ...baseEnv, FAKE_UID: "1000" } },
    );
    assert.equal(nonRoot.status, 0, nonRoot.stderr);
    assert.equal(existsSync(installedUnit), false);
    assert.match(nonRoot.stdout, /activate with: sudo cp/);
    const nonRootLog = await readFile(actionLog, "utf8");
    assert.equal(nonRootLog.includes("systemctl enable"), false);
    assert.equal(nonRootLog.includes("systemctl restart"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectHostHardware containerEngine + wallMode, deploy/thermite TMPDIR/unit/fail-fast/machineId, setup.sh machineId writeback, and join.sh local-host.json sync", async () => {
  // 1. detectHostHardware reports containerEngine + wallMode accurately across Linux engines and darwin.
  const quietDevices = {
    cpu: { loadAvg: () => [0.1] },
    cuda: {
      execProbe: async () => ({ ok: false, stdout: "", stderr: "missing", exitCode: 1 }),
    },
    metal: { platform: "linux" as const },
  };
  const hwPodman = await detectHostHardware({
    ...quietDevices,
    platform: "linux",
    env: {},
    execProbe: async (argv) =>
      argv[0] === "podman" && argv[1] === "info"
        ? { ok: true, stdout: "ok", stderr: "", exitCode: 0 }
        : { ok: false, stdout: "", stderr: "no", exitCode: 1 },
  });
  assert.equal(hwPodman.containerEngine, "podman");
  assert.equal(hwPodman.wallMode, "container");

  const hwDocker = await detectHostHardware({
    ...quietDevices,
    platform: "linux",
    env: { THERMITE_ENGINE: "docker" },
    execProbe: async (argv) =>
      argv[0] === "docker" && argv[1] === "info"
        ? { ok: true, stdout: "ok", stderr: "", exitCode: 0 }
        : { ok: false, stdout: "", stderr: "no", exitCode: 1 },
  });
  assert.equal(hwDocker.containerEngine, "docker");
  assert.equal(hwDocker.wallMode, "container");

  const hwNone = await detectHostHardware({
    ...quietDevices,
    platform: "linux",
    env: {},
    execProbe: async () => ({ ok: false, stdout: "", stderr: "no", exitCode: 1 }),
  });
  assert.equal(hwNone.containerEngine, null);
  assert.equal(hwNone.wallMode, "host");

  const hwDarwin = await detectHostHardware({
    ...quietDevices,
    platform: "darwin",
    env: { THERMITE_ENGINE: "docker" },
    execProbe: async () => ({ ok: true, stdout: "ok", stderr: "", exitCode: 0 }),
  });
  assert.equal(hwDarwin.containerEngine, null);
  assert.equal(hwDarwin.wallMode, "host");

  const dir = await mkdtemp(join(tmpdir(), "thermite-local-attach-sync-"));
  try {
    // 2. deploy/thermite write_local_runner_service_unit + cmd_enroll_local_runner legacy-unit fail-fast & TMPDIR/machineId writeback.
    const homeDir = join(dir, "thermite-home");
    const dataDir = join(dir, "thermite-data");
    const runnerDataDir = join(dir, "thermite-runner");
    const etcDir = join(dir, "thermite-etc");
    const systemdDir = join(dir, "systemd");
    const fakeBin = join(dir, "fake-bin");
    const cliLog = join(dir, "deploy-cli.log");
    const tmpEnvLog = join(dir, "deploy-tmpdir.log");
    await mkdir(homeDir, { recursive: true });
    await mkdir(join(dataDir, "control", "requests"), { recursive: true });
    await mkdir(join(dataDir, "control", "receipts"), { recursive: true });
    await mkdir(join(dataDir, "data"), { recursive: true });
    await mkdir(runnerDataDir, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await mkdir(systemdDir, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(homeDir, "compose.yaml"), "name: thermite\nservices: {}\n", "utf8");
    await writeFile(join(homeDir, ".env"), "THERMITE_PORT=8892\n", "utf8");

    const fakeCli = join(dir, "fake-cli.ts");
    await writeFile(
      fakeCli,
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "detect-devices") {
  process.stdout.write(JSON.stringify({
    hostname: "gpu-host",
    platform: "linux",
    arch: "x64",
    detectedAt: "2026-12-31T00:00:00.000Z",
    wallMode: "container",
    containerEngine: "podman",
    devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)" }],
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "join") {
  const tmpDir = process.env.TMPDIR ?? "";
  appendFileSync(${JSON.stringify(tmpEnvLog)}, tmpDir + "\\n");
  if (tmpDir) {
    mkdirSync(join(tmpDir, "thermite-wall-test123"), { recursive: true });
    mkdirSync(join(tmpDir, "thermite-selftest-test456"), { recursive: true });
  }
  const cfgIdx = args.indexOf("--config-dir");
  const wallIdx = args.indexOf("--wall");
  const w = wallIdx >= 0 ? args[wallIdx + 1] : "host";
  if (cfgIdx >= 0 && args[cfgIdx + 1]) {
    mkdirSync(args[cfgIdx + 1], { recursive: true });
    writeFileSync(
      join(args[cfgIdx + 1], "runner.json"),
      JSON.stringify({
        machineId: "m_container_42",
        wallPlugin: w === "container" ? "wall-container" : "wall-host",
      }) + "\\n",
    );
  }
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );
    await writeFile(
      join(fakeBin, "id"),
      `#!/bin/sh
if [ "\${1:-}" = "-u" ] && [ "$#" -eq 1 ]; then
  printf '%s\\n' "\${FAKE_UID:-0}"
  exit 0
fi
if [ "\${1:-}" = "-u" ] && [ "\${2:-}" = "thermite-runner" ]; then
  exit 1
fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(join(fakeBin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(
      join(fakeBin, "podman"),
      `#!/bin/sh\nif [ "\${1:-}" = "info" ]; then exit 0; fi\nexit 1\n`,
      { mode: 0o755 },
    );
    await writeFile(join(fakeBin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const deployEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      THERMITE_HOME: homeDir,
      THERMITE_DATA: dataDir,
      THERMITE_RUNNER_DATA: runnerDataDir,
      THERMITE_ETC: etcDir,
      THERMITE_SYSTEMD_DIR: systemdDir,
      THERMITE_CLI_ENTRY: fakeCli,
      FAKE_UID: "0",
    };

    // 2a. upgrade-local-runner --sync-unit container writes Delegate=yes + TMPDIR + PrivateTmp=yes (no NoNewPrivileges=yes) and creates 0700 runner tmp.
    const syncContainer = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--sync-unit", "container"],
      { env: deployEnv },
    );
    assert.equal(syncContainer.status, 0, syncContainer.stderr);
    const unitPath = join(systemdDir, "thermite-runner.service");
    const containerUnit = await readFile(unitPath, "utf8");
    assert.match(containerUnit, /^User=thermite-runner$/m);
    assert.match(containerUnit, /^Group=thermite-runner$/m);
    assert.match(containerUnit, /^Delegate=yes$/m);
    assert.match(containerUnit, /^PrivateTmp=yes$/m);
    assert.ok(containerUnit.includes(`Environment="TMPDIR=${join(runnerDataDir, "tmp")}"`));
    assert.equal(/NoNewPrivileges=yes/.test(containerUnit), false);
    assert.equal((await stat(join(runnerDataDir, "tmp"))).mode & 0o777, 0o700);

    // 2b. upgrade-local-runner --sync-unit host writes NoNewPrivileges=yes + PrivateTmp=yes (without TMPDIR or Delegate=yes).
    const syncHost = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--sync-unit", "host"],
      { env: deployEnv },
    );
    assert.equal(syncHost.status, 0, syncHost.stderr);
    const hostUnit = await readFile(unitPath, "utf8");
    assert.match(hostUnit, /^User=thermite-runner$/m);
    assert.match(hostUnit, /^NoNewPrivileges=yes$/m);
    assert.match(hostUnit, /^PrivateTmp=yes$/m);
    assert.equal(/TMPDIR=/.test(hostUnit), false);
    assert.equal(/Delegate=yes/.test(hostUnit), false);

    // 2c. Explicit wall=container against NoNewPrivileges=yes unit fails fast BEFORE calling join and points to `sudo thermite upgrade-local-runner --wall container`.
    const reqDir = join(dataDir, "control", "requests");
    const rcptDir = join(dataDir, "control", "receipts");
    const secretTokFail1 = "thm_join_legacy_nnp_tok_12345";
    await writeFile(
      join(reqDir, "01-nnp.json"),
      JSON.stringify({
        action: "enroll-local-runner",
        token: secretTokFail1,
        wall: "container",
      }),
      "utf8",
    );
    const failNnp = await runCmd(repoFile("deploy/thermite"), ["apply"], { env: deployEnv });
    assert.notEqual(failNnp.status, 0);
    assert.match(failNnp.stderr, /sudo thermite upgrade-local-runner --wall container/);
    assert.equal(failNnp.stderr.includes(secretTokFail1), false);
    assert.equal(existsSync(cliLog), false, "fail-fast must abort before invoking join");
    const rcptNnp = JSON.parse(await readFile(join(rcptDir, "01-nnp.receipt.json"), "utf8")) as {
      status: string;
      detail: string;
    };
    assert.equal(rcptNnp.status, "failed");
    assert.match(rcptNnp.detail, /sudo thermite upgrade-local-runner --wall container/);
    assert.equal(rcptNnp.detail.includes(secretTokFail1), false);

    // 2c-ii. `upgrade-local-runner --wall container` overrides an existing wall-host runner.json and documents --wall in --help.
    const helpRes = await runCmd(repoFile("deploy/thermite"), ["upgrade-local-runner", "--help"], {
      env: deployEnv,
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--wall container\|host/);
    await writeFile(
      join(runnerDataDir, "runner.json"),
      `${JSON.stringify({ machineId: "m_prev_host", wallPlugin: "wall-host" })}\n`,
      "utf8",
    );
    const upgradeToContainer = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--sync-unit", "container"],
      { env: deployEnv },
    );
    assert.equal(upgradeToContainer.status, 0, upgradeToContainer.stderr);
    assert.match(await readFile(unitPath, "utf8"), /^Delegate=yes$/m);
    assert.equal(/NoNewPrivileges=yes/.test(await readFile(unitPath, "utf8")), false);
    // Reset to host unit for 2d legacy check
    await runCmd(repoFile("deploy/thermite"), ["upgrade-local-runner", "--sync-unit", "host"], {
      env: deployEnv,
    });
    await rm(join(runnerDataDir, "runner.json"), { force: true });

    // 2d. Explicit wall=container against legacy User=thermite unit (even without NoNewPrivileges=yes) also fails fast.
    await writeFile(
      unitPath,
      "[Unit]\nDescription=Legacy\n[Service]\nUser=thermite\nExecStart=/usr/local/bin/thermite runner\n",
      "utf8",
    );
    await writeFile(
      join(reqDir, "02-legacy-user.json"),
      JSON.stringify({
        action: "enroll-local-runner",
        token: "thm_join_legacy_usr_tok_67890",
        wall: "container",
      }),
      "utf8",
    );
    const failLegacyUser = await runCmd(repoFile("deploy/thermite"), ["apply"], { env: deployEnv });
    assert.notEqual(failLegacyUser.status, 0);
    assert.match(failLegacyUser.stderr, /sudo thermite upgrade-local-runner --wall container/);
    assert.equal(existsSync(cliLog), false, "legacy User=thermite must abort before invoking join");

    // 2d-ii. Full `upgrade-local-runner --wall container --no-start` overrides existing wall-host runner.json (no dead-end loop).
    const upgBin = join(dir, "upg-bin");
    await mkdir(upgBin, { recursive: true });
    await writeFile(
      join(upgBin, "id"),
      `#!/bin/sh
if [ "\${1:-}" = "-u" ] && [ "$#" -eq 1 ]; then printf '0\\n'; exit 0; fi
if [ "\${1:-}" = "-u" ] && [ "\${2:-}" = "thermite-runner" ]; then printf '65534\\n'; exit 0; fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );
    const upgRunuserLog = join(dir, "upg-runuser.log");
    await writeFile(
      join(upgBin, "runuser"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${upgRunuserLog}"
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$1" = "--" ] && shift
exec "$@"
`,
      { mode: 0o755 },
    );
    const upgChownLog = join(dir, "upg-chown.log");
    await writeFile(
      join(upgBin, "chown"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${upgChownLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    await writeFile(join(upgBin, "loginctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const stub of ["useradd", "usermod", "systemctl"]) {
      await writeFile(join(upgBin, stub), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const controlUnitPath = join(systemdDir, "thermite-control.service");
    await writeFile(
      controlUnitPath,
      "[Unit]\nDescription=Legacy\n[Service]\nNoNewPrivileges=yes\nProtectHome=yes\nProtectControlGroups=yes\n",
      "utf8",
    );
    const podmanSubuidFile = join(
      runnerDataDir,
      ".local",
      "share",
      "containers",
      "storage",
      "overlay",
      "subuid-entry",
    );
    await mkdir(dirname(podmanSubuidFile), { recursive: true });
    await writeFile(podmanSubuidFile, "subuid-data\n", "utf8");
    const staleLocalHostPath = join(dataDir, "data", "local-host.json");
    await writeFile(
      staleLocalHostPath,
      `${JSON.stringify({ hostname: "alpha4-host", platform: "linux", arch: "x64", wallMode: "host", devices: [] })}\n`,
      "utf8",
    );
    await writeFile(
      join(runnerDataDir, "runner.json"),
      `${JSON.stringify({ machineId: "m_host_old", wallPlugin: "wall-host" })}\n`,
      "utf8",
    );
    const fullUpgradeContainer = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--wall", "container", "--no-start"],
      { env: { ...deployEnv, PATH: `${upgBin}:${fakeBin}:${process.env.PATH ?? ""}` } },
    );
    assert.equal(fullUpgradeContainer.status, 0, fullUpgradeContainer.stderr);
    assert.match(
      fullUpgradeContainer.stderr,
      /warning: failed to enable systemd linger for thermite-runner/i,
    );
    const upgradedUnit = await readFile(unitPath, "utf8");
    assert.match(upgradedUnit, /^Delegate=yes$/m);
    assert.equal(/NoNewPrivileges=yes/.test(upgradedUnit), false);
    assert.ok(upgradedUnit.includes(`Environment="TMPDIR=${join(runnerDataDir, "tmp")}"`));
    assert.match(upgradedUnit, /^Wants=network-online\.target$/m);
    assert.match(upgradedUnit, /^After=network-online\.target thermite\.service$/m);
    assert.match(upgradedUnit, /^Wants=user-runtime-dir@65534\.service$/m);
    assert.match(upgradedUnit, /^After=user-runtime-dir@65534\.service$/m);
    const syncedControlUnit = await readFile(controlUnitPath, "utf8");
    const canonicalControlUnit = await readFile(
      repoFile("deploy/systemd/thermite-control.service"),
      "utf8",
    );
    assert.equal(syncedControlUnit.trim(), canonicalControlUnit.trim());
    const chownCalls = await readFile(upgChownLog, "utf8");
    assert.equal(
      chownCalls.includes("-R"),
      false,
      `upgrade-local-runner must never invoke recursive chown -R:\n${chownCalls}`,
    );
    assert.equal(
      chownCalls.includes(".local"),
      false,
      `upgrade-local-runner must never chown rootless Podman storage:\n${chownCalls}`,
    );
    assert.match(chownCalls, /thermite-runner:thermite-runner .*runner\.json/);
    const syncedLocalHost = JSON.parse(await readFile(staleLocalHostPath, "utf8")) as {
      machineId?: string;
      wallMode?: string;
      containerEngine?: string | null;
    };
    assert.equal(syncedLocalHost.machineId, "m_host_old");
    assert.equal(syncedLocalHost.wallMode, "host");
    assert.equal(syncedLocalHost.containerEngine, "podman");
    const upgRunuserTrace = await readFile(upgRunuserLog, "utf8");
    assert.match(upgRunuserTrace, /-u thermite-runner [\s\S]*chmod 0700/);
    const badWallUpg = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--wall", "invalid"],
      { env: deployEnv },
    );
    assert.notEqual(badWallUpg.status, 0);
    await rm(join(runnerDataDir, "runner.json"), { force: true });

    // 2e. After upgrading unit to container mode, explicit wall=container succeeds, sets TMPDIR, cleans stale probe dirs, and persists machineId + wallMode + containerEngine.
    const resync = await runCmd(
      repoFile("deploy/thermite"),
      ["upgrade-local-runner", "--sync-unit", "container"],
      { env: deployEnv },
    );
    assert.equal(resync.status, 0, resync.stderr);
    await writeFile(
      join(reqDir, "03-container-ok.json"),
      JSON.stringify({
        action: "enroll-local-runner",
        token: "thm_join_container_ok_12345",
        wall: "container",
      }),
      "utf8",
    );
    const okContainer = await runCmd(repoFile("deploy/thermite"), ["apply"], { env: deployEnv });
    assert.equal(okContainer.status, 0, okContainer.stderr);
    assert.equal((await readFile(tmpEnvLog, "utf8")).trim(), join(runnerDataDir, "tmp"));
    assert.equal(existsSync(join(runnerDataDir, "tmp", "thermite-wall-test123")), false);
    assert.equal(existsSync(join(runnerDataDir, "tmp", "thermite-selftest-test456")), false);
    const enrolledHost = JSON.parse(
      await readFile(join(dataDir, "data", "local-host.json"), "utf8"),
    ) as { machineId?: string; wallMode?: string; containerEngine?: string | null };
    assert.equal(enrolledHost.machineId, "m_container_42");
    assert.equal(enrolledHost.wallMode, "container");
    assert.equal(enrolledHost.containerEngine, "podman");

    // 3. setup.sh persists machineId + actual wallMode into local-host.json on BOTH fresh auto-enroll AND reused runner.json.
    const setupData = join(dir, "setup-data");
    const setupRunnerData = join(dir, "setup-runner");
    const setupEtc = join(dir, "setup-etc");
    const setupSystemd = join(dir, "setup-systemd");
    const setupBin = join(dir, "setup-bin");
    const setupTmpLog = join(dir, "setup-tmpdir.log");
    await mkdir(join(setupData, "data"), { recursive: true });
    await mkdir(setupRunnerData, { recursive: true });
    await mkdir(setupEtc, { recursive: true });
    await mkdir(setupSystemd, { recursive: true });
    await mkdir(setupBin, { recursive: true });

    const setupFakeThermite = join(setupBin, "thermite");
    await writeFile(
      setupFakeThermite,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "detect-devices" ]]; then
  printf '{"hostname":"setup-container-box","platform":"linux","arch":"x64","detectedAt":"2026-12-31T00:00:00.000Z","wallMode":"container","containerEngine":"podman","devices":[{"id":"cpu-0","kind":"cpu","name":"CPU"}]}\\n'
  exit 0
fi
if [[ "\${1:-}" == "mint-local-token" ]]; then
  printf 'thm_join_setup_auto_987654\\n'
  exit 0
fi
if [[ "\${1:-}" == "join" ]]; then
  printf '%s\\n' "\${TMPDIR:-}" >> "${setupTmpLog}"
  if [[ -n "\${TMPDIR:-}" ]]; then
    mkdir -p "\${TMPDIR}/thermite-wall-setup-probe"
  fi
  mkdir -p "${setupRunnerData}"
  printf 'SU_SEED\\n' > "${setupRunnerData}/runner.nk"
  printf '{"machineId":"m_setup_auto_9","wallPlugin":"wall-container"}\\n' > "${setupRunnerData}/runner.json"
  exit 0
fi
if [[ "\${1:-}" == "upgrade-local-runner" ]]; then
  exec "${repoFile("deploy/thermite")}" "$@"
fi
exit 0
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(setupBin, "id"),
      `#!/bin/sh
if [ "\${1:-}" = "-u" ] && [ "$#" -eq 1 ]; then
  printf '%s\\n' "\${FAKE_UID:-0}"
  exit 0
fi
if [ "\${1:-}" = "-u" ] && { [ "\${2:-}" = "thermite-runner" ] || [ "\${2:-}" = "thermite" ]; }; then
  exit 1
fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(join(setupBin, "systemctl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    await writeFile(join(setupBin, "curl"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    await writeFile(
      join(setupBin, "podman"),
      `#!/usr/bin/env bash\n[[ "\${1:-}" == "info" ]] && exit 0 || exit 1\n`,
      { mode: 0o755 },
    );
    await writeFile(join(setupBin, "docker"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });

    const setupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${setupBin}:${process.env.PATH ?? ""}`,
      THERMITE_DATA: setupData,
      THERMITE_RUNNER_DATA: setupRunnerData,
      THERMITE_ETC: setupEtc,
      THERMITE_SYSTEMD_DIR: setupSystemd,
      THERMITE_BIN_LINK: setupFakeThermite,
      THERMITE_PORT: "8813",
      THERMITE_RUNNER_VERIFY_INTERVAL: "0.01",
    };
    delete setupEnv.THERMITE_LOCAL_JOIN_TOKEN;
    delete setupEnv.THERMITE_LOCAL_WALL;

    const setupProbe = await runCmd(
      "bash",
      ["-c", 'source "$1"; probe_local_host_devices', "_", repoFile("setup.sh")],
      { env: setupEnv },
    );
    assert.equal(setupProbe.status, 0, setupProbe.stderr);
    const setupHostPath = join(setupData, "data", "local-host.json");
    const setupProbed = JSON.parse(await readFile(setupHostPath, "utf8")) as {
      wallMode?: string;
      containerEngine?: string | null;
      machineId?: string;
    };
    assert.equal(setupProbed.wallMode, "container");
    assert.equal(setupProbed.containerEngine, "podman");
    assert.equal(setupProbed.machineId, undefined);

    // 3a. Fresh auto-enrollment writes machineId + wallMode, passes TMPDIR, and cleans probe dir.
    const setupAuto = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: setupEnv },
    );
    assert.equal(setupAuto.status, 0, setupAuto.stderr);
    assert.equal((await readFile(setupTmpLog, "utf8")).trim(), join(setupRunnerData, "tmp"));
    assert.equal(existsSync(join(setupRunnerData, "tmp", "thermite-wall-setup-probe")), false);
    const setupAfterAuto = JSON.parse(await readFile(setupHostPath, "utf8")) as {
      machineId?: string;
      wallMode?: string;
    };
    assert.equal(setupAfterAuto.machineId, "m_setup_auto_9");
    assert.equal(setupAfterAuto.wallMode, "container");
    assert.equal((await stat(setupHostPath)).mode & 0o777, 0o644);

    // 3b. Reusing an existing runner.json (e.g. re-enrolled under a different machineId/wall) also updates local-host.json.
    await writeFile(
      join(setupRunnerData, "runner.json"),
      `${JSON.stringify({ machineId: "m_reused_host_7", wallPlugin: "wall-host" })}\n`,
      "utf8",
    );
    const setupReuse = await runCmd(
      "bash",
      ["-c", 'source "$1"; NO_RUNNER=0; start_and_verify', "_", repoFile("setup.sh")],
      { env: setupEnv },
    );
    assert.equal(setupReuse.status, 0, setupReuse.stderr);
    const setupAfterReuse = JSON.parse(await readFile(setupHostPath, "utf8")) as {
      machineId?: string;
      wallMode?: string;
    };
    assert.equal(setupAfterReuse.machineId, "m_reused_host_7");
    assert.equal(setupAfterReuse.wallMode, "host");

    // 4. join.sh best-effort local-host.json sync (root regular file, non-root skip, missing/symlink non-fatal).
    const joinDir = join(dir, "join-sync");
    const joinBin = join(joinDir, "bin");
    const joinShim = join(joinDir, "shim");
    const joinCfg = join(joinDir, "cfg");
    const joinLhDir = join(joinDir, "data");
    const joinLhFile = join(joinLhDir, "local-host.json");
    await mkdir(joinBin, { recursive: true });
    await mkdir(joinShim, { recursive: true });
    await mkdir(joinLhDir, { recursive: true });

    await writeFile(
      join(joinBin, "id"),
      `#!/bin/sh
if [ "\${1:-}" = "-u" ] && [ "$#" -eq 1 ]; then
  printf '%s\\n' "\${FAKE_UID:-0}"
  exit 0
fi
if [ "\${1:-}" = "-u" ] && [ "\${2:-}" = "thermite" ]; then
  exit 1
fi
exec /usr/bin/id "$@"
`,
      { mode: 0o755 },
    );
    const joinFakeCli = join(joinDir, "fake-thermite-join");
    await writeFile(
      joinFakeCli,
      `#!/bin/sh
mkdir -p -- "\${THERMITE_RUNNER_CONFIG_DIR}"
printf '{"machineId":"%s","wallPlugin":"%s"}\\n' "\${FAKE_JOIN_MACHINE_ID:-m_join_1}" "\${FAKE_JOIN_WALL_PLUGIN:-wall-container}" > "\${THERMITE_RUNNER_CONFIG_DIR}/runner.json"
exit 0
`,
      { mode: 0o755 },
    );
    for (const cmd of [
      "sh",
      "uname",
      "cat",
      "cp",
      "chmod",
      "mkdir",
      "rm",
      "mv",
      "mktemp",
      "dirname",
      "basename",
      "sed",
      "awk",
      "grep",
      "git",
      "hostname",
      "ln",
    ]) {
      const found = await runCmd("sh", ["-c", `command -v ${cmd}`]);
      if (found.status === 0 && found.stdout.trim()) {
        await runCmd("ln", ["-sf", found.stdout.trim(), join(joinShim, cmd)]);
      }
    }
    await runCmd("ln", ["-sf", process.execPath, join(joinShim, "node")]);

    const joinBaseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${joinBin}:${joinShim}`,
      THERMITE_BIN: joinFakeCli,
      THERMITE_LOCAL_HOST_JSON: joinLhFile,
    };

    const seedLocalHost = async () => {
      await writeFile(
        joinLhFile,
        `${JSON.stringify({
          hostname: "custom-box",
          platform: "linux",
          arch: "x64",
          wallMode: "host",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        })}\n`,
        { mode: 0o644 },
      );
    };

    // 4a. Root + regular local-host.json + wall-container runner.json updates machineId and wallMode="container".
    await seedLocalHost();
    const joinRootContainer = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_sync_container",
        "--wall",
        "host",
        "--config-dir",
        joinCfg,
        "--yes",
      ],
      {
        env: {
          ...joinBaseEnv,
          FAKE_UID: "0",
          FAKE_JOIN_MACHINE_ID: "m_joined_custom_1",
          FAKE_JOIN_WALL_PLUGIN: "wall-container",
        },
      },
    );
    assert.equal(joinRootContainer.status, 0, joinRootContainer.stderr);
    const lhAfterContainer = JSON.parse(await readFile(joinLhFile, "utf8")) as {
      hostname: string;
      machineId?: string;
      wallMode?: string;
    };
    assert.equal(lhAfterContainer.hostname, "custom-box");
    assert.equal(lhAfterContainer.machineId, "m_joined_custom_1");
    assert.equal(lhAfterContainer.wallMode, "container");
    assert.equal((await stat(joinLhFile)).mode & 0o777, 0o644);

    // 4b. Root + wall-host updates wallMode="host" and new machineId.
    const joinRootHost = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_sync_host",
        "--wall",
        "host",
        "--config-dir",
        joinCfg,
        "--yes",
      ],
      {
        env: {
          ...joinBaseEnv,
          FAKE_UID: "0",
          FAKE_JOIN_MACHINE_ID: "m_joined_custom_2",
          FAKE_JOIN_WALL_PLUGIN: "wall-host",
        },
      },
    );
    assert.equal(joinRootHost.status, 0, joinRootHost.stderr);
    const lhAfterHost = JSON.parse(await readFile(joinLhFile, "utf8")) as {
      machineId?: string;
      wallMode?: string;
    };
    assert.equal(lhAfterHost.machineId, "m_joined_custom_2");
    assert.equal(lhAfterHost.wallMode, "host");

    // 4c. Non-root leaves local-host.json untouched and succeeds.
    await seedLocalHost();
    const joinNonRoot = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_sync_nonroot",
        "--wall",
        "host",
        "--config-dir",
        joinCfg,
        "--yes",
      ],
      {
        env: {
          ...joinBaseEnv,
          FAKE_UID: "1000",
          FAKE_JOIN_MACHINE_ID: "m_should_not_write",
          FAKE_JOIN_WALL_PLUGIN: "wall-container",
        },
      },
    );
    assert.equal(joinNonRoot.status, 0, joinNonRoot.stderr);
    const lhAfterNonRoot = JSON.parse(await readFile(joinLhFile, "utf8")) as {
      machineId?: string;
      wallMode?: string;
    };
    assert.equal(lhAfterNonRoot.machineId, undefined);
    assert.equal(lhAfterNonRoot.wallMode, "host");

    // 4d. Symlinked local-host.json is ignored non-fatally and symlink target is never mutated.
    const symlinkTarget = join(joinDir, "untouched-target.json");
    await writeFile(symlinkTarget, '{"secret":true}\n', "utf8");
    await rm(joinLhFile, { force: true });
    await symlink(symlinkTarget, joinLhFile);
    const joinSymlink = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_sync_symlink",
        "--wall",
        "host",
        "--config-dir",
        joinCfg,
        "--yes",
      ],
      { env: { ...joinBaseEnv, FAKE_UID: "0" } },
    );
    assert.equal(joinSymlink.status, 0, joinSymlink.stderr);
    assert.equal(await readFile(symlinkTarget, "utf8"), '{"secret":true}\n');

    // 4e. Missing local-host.json is completely non-fatal.
    await rm(joinLhFile, { force: true });
    const joinMissing = await runCmd(
      "sh",
      [
        repoFile("join.sh"),
        "--pair",
        "thm_pair_v1_sync_missing",
        "--wall",
        "host",
        "--config-dir",
        joinCfg,
        "--yes",
      ],
      { env: { ...joinBaseEnv, FAKE_UID: "0" } },
    );
    assert.equal(joinMissing.status, 0, joinMissing.stderr);
    assert.equal(existsSync(joinLhFile), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("join.sh --upgrade sets a+rX bundle perms, preserves Control host wrapper link, and auto-detects /var/lib/thermite-runner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-upgrade-fixes-"));
  try {
    const srcDir = join(dir, "src");
    const appDir = join(dir, "opt-app");
    const hostHome = join(dir, "opt-thermite");
    const binDir = join(dir, "usr-local-bin");
    const binLink = join(binDir, "thermite");
    const defaultCfgDir = join(dir, "default-runner-cfg");
    const localRunnerDir = join(dir, "thermite-runner");
    const shimDir = join(dir, "shim");

    await mkdir(join(srcDir, "packages", "core"), { recursive: true });
    await mkdir(join(srcDir, "packages", "runner"), { recursive: true });
    await mkdir(join(srcDir, "packages", "cli", "src"), { recursive: true });
    await mkdir(join(srcDir, "node_modules"), { recursive: true });
    await writeFile(
      join(srcDir, "package.json"),
      '{"name":"thermite","version":"1.0.0-alpha.5"}\n',
    );
    await writeFile(join(srcDir, "package-lock.json"), '{"lockfileVersion":3}\n');
    await writeFile(
      join(srcDir, "packages", "runner", "package.json"),
      '{"name":"@thermite/runner","version":"1.0.0-alpha.5"}\n',
    );
    await writeFile(join(srcDir, "packages", "cli", "src", "bin.ts"), "export {};\n", {
      mode: 0o600,
    });

    await mkdir(hostHome, { recursive: true });
    await writeFile(join(hostHome, "compose.yaml"), "name: thermite\nservices: {}\n");
    const hostWrapper = join(hostHome, "thermite");
    await writeFile(hostWrapper, "#!/bin/sh\necho host-wrapper\n", { mode: 0o755 });
    await mkdir(binDir, { recursive: true });
    await symlink("/opt/thermite/thermite", binLink);

    await mkdir(defaultCfgDir, { recursive: true });
    await mkdir(localRunnerDir, { recursive: true });
    await writeFile(
      join(localRunnerDir, "runner.json"),
      '{"machineId":"m_local_1","wallPlugin":"wall-container"}\n',
    );
    await writeFile(join(localRunnerDir, "runner.nk"), "SU_LOCAL_SEED\n");

    await mkdir(shimDir, { recursive: true });
    for (const cmd of [
      "sh",
      "uname",
      "cat",
      "cp",
      "chmod",
      "mkdir",
      "rm",
      "mv",
      "mktemp",
      "dirname",
      "basename",
      "sed",
      "awk",
      "grep",
      "head",
      "ln",
      "readlink",
      "id",
      "tr",
    ]) {
      const found = await runCmd("sh", ["-c", `command -v ${cmd}`]);
      if (found.status === 0 && found.stdout.trim()) {
        await runCmd("ln", ["-sf", found.stdout.trim(), join(shimDir, cmd)]);
      }
    }
    await runCmd("ln", ["-sf", process.execPath, join(shimDir, "node")]);
    await writeFile(join(shimDir, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: shimDir,
      THERMITE_SOURCE_DIR: srcDir,
      THERMITE_RUNNER_APP_DIR: appDir,
      THERMITE_BIN_LINK: binLink,
      THERMITE_HOME: hostHome,
      THERMITE_RUNNER_CONFIG_DIR: defaultCfgDir,
      THERMITE_LOCAL_RUNNER_DIR: localRunnerDir,
    };

    // 1. Auto-detects THERMITE_LOCAL_RUNNER_DIR when --config-dir is omitted and default lacks runner.json;
    //    sets a+rX on staged bundle even under umask 077; preserves /opt/thermite/thermite symlink.
    const upgRes = await runCmd(
      "sh",
      ["-c", 'umask 077; exec sh "$1" --upgrade --yes', "_", repoFile("join.sh")],
      { env: baseEnv },
    );
    assert.equal(upgRes.status, 0, upgRes.stderr);
    assert.ok(upgRes.stdout.includes(`preserved ${localRunnerDir}/runner.json`));
    assert.ok(upgRes.stdout.includes("preserving existing host stack wrapper"));
    assert.equal(await readlink(binLink), "/opt/thermite/thermite");

    const appDirMode = (await stat(appDir)).mode & 0o777;
    const binTsMode = (await stat(join(appDir, "packages", "cli", "src", "bin.ts"))).mode & 0o777;
    assert.equal(
      appDirMode & 0o005,
      0o005,
      `app dir must be world-readable/traversable (got 0${appDirMode.toString(8)})`,
    );
    assert.equal(
      binTsMode & 0o004,
      0o004,
      `bundled bin.ts must be world-readable (got 0${binTsMode.toString(8)})`,
    );

    // 2. Also preserves host wrapper when THERMITE_BIN_LINK is a regular file alongside THERMITE_HOME compose.yaml + thermite.
    await rm(binLink, { force: true });
    await writeFile(binLink, "#!/bin/sh\necho custom-host-wrapper\n", { mode: 0o755 });
    const upgHostHomeRes = await runCmd("sh", [repoFile("join.sh"), "--upgrade", "--yes"], {
      env: baseEnv,
    });
    assert.equal(upgHostHomeRes.status, 0, upgHostHomeRes.stderr);
    assert.equal((await lstat(binLink)).isSymbolicLink(), false);
    assert.equal(await readFile(binLink, "utf8"), "#!/bin/sh\necho custom-host-wrapper\n");

    // 3. Explicit --config-dir pointing to an empty directory must NOT silently fall back to localRunnerDir.
    const explicitMissing = await runCmd(
      "sh",
      [repoFile("join.sh"), "--upgrade", "--config-dir", defaultCfgDir, "--yes"],
      { env: baseEnv },
    );
    assert.notEqual(explicitMissing.status, 0);
    assert.match(explicitMissing.stderr, /No existing enrolled runner config found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
