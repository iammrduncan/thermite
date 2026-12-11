import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The rc demo scripts, run for real: a server is spawned from source, and
// each script's mount is made the way the README shows it, through plan9web's
// Node machine. plan9web is not a dependency of this repository, so the suite
// skips when its checkout is absent; set PLAN9WEB to its path.

const HERE = fileURLToPath(new URL("..", import.meta.url));
const DEMOS = path.join(HERE, "demos");
const PLAN9WEB = process.env.PLAN9WEB ?? path.join(homedir(), "src", "plan9web");
const KERNEL = path.join(PLAN9WEB, "k", "build", "src", "main", "node.js");
const P9NODE = path.join(PLAN9WEB, "dl", "node", "bin", "node");
const NODE = existsSync(P9NODE) ? P9NODE : process.execPath;
const PRESENT = existsSync(KERNEL) && existsSync(path.join(DEMOS, "probe.rc"));

if (!PRESENT) {
  test("the rc demo scripts", () => {
    test.skip(`plan9web not found at ${PLAN9WEB}; set PLAN9WEB to run them`);
  });
} else {
  // The mount each script needs before it runs — the README's srv lines.
  const SETUP: Record<string, string> = {
    "probe.rc": "mkdir /n/thermite; srv -m $thermite9p thermite /n/thermite",
    "job.rc": "mkdir /n/thermite; srv -m $thermite9p thermite /n/thermite",
    "metrics.rc": "mkdir /n/thermite; srv -m $thermite9p thermite /n/thermite",
    "onemeasure.rc": "mkdir /n/thermite; srv -m $thermite9p thermite /n/thermite",
    "watch.rc": "mkdir /n/thermite; srv -m $thermite9p thermite /n/thermite",
    "scratch.rc": "mkdir /n/thermite; srv -mc $thermite9p thermite /n/thermite",
    "contend.rc":
      "mkdir /n/a /n/b; srv -m $thermite9p thermite /n/a; srv -m $thermite9p thermite /n/b",
  };

  const server = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      path.join(HERE, "src", "bin.ts"),
      "--ws",
      "0",
      "--host",
      "127.0.0.1",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not listen")), 30_000);
    server.stderr?.on("data", (d: Buffer) => {
      const m = /listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(d.toString());
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    server.once("exit", (code) => reject(new Error(`server exited ${code ?? ""}`)));
  });
  after(() => server.kill());

  const runDemo = (script: string): { status: number | null; out: string } => {
    const setup = SETUP[script];
    if (!setup) throw new Error(`no mount setup for ${script}`);
    const r = spawnSync(
      NODE,
      [
        KERNEL,
        `--env=thermite9p=ws!127.0.0.1:${port}!9p`,
        `--mount=/demos:${DEMOS}`,
        "--",
        "rc",
        "-c",
        `${setup}; rc /demos/${script}`,
      ],
      { encoding: "utf8", timeout: 90_000 },
    );
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  test("probe.rc lists the probed devices and their descriptions", () => {
    const { status, out } = runDemo("probe.rc");
    assert.equal(status, 0, out);
    assert.match(out, /cpu-0/);
    assert.match(out, /"kind":"cpu"/);
    assert.match(out, /"plugin":"device-cpu"/);
  });

  test("job.rc holds the device for a block and shows the lifecycle", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("job.rc");
    assert.equal(status, 0, out);
    assert.match(out, /"drained":(true|false)/);
    assert.match(out, /"ok":true/);
    assert.match(out, /released/);
  });

  test("metrics.rc returns the last-line metrics a harness parses", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("metrics.rc");
    assert.equal(status, 0, out);
    assert.match(out, /"ok":true/);
    assert.match(out, /"metrics":\{"score":42\}/);
  });

  test("onemeasure.rc refuses a second command while one runs", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("onemeasure.rc");
    assert.equal(status, 0, out);
    assert.match(out, /Device or resource busy/);
    assert.match(out, /"ok":true/);
  });

  test("watch.rc polls fresh telemetry on every read", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("watch.rc");
    assert.equal(status, 0, out);
    assert.match(out, /"id":"cpu-0","utilizationPct"/);
  });

  test("scratch.rc writes the connection's own namespace", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("scratch.rc");
    assert.equal(status, 0, out);
    assert.match(out, /scratch notes/);
    assert.match(out, /devices/);
  });

  test("contend.rc refuses one client while another holds", { timeout: 120_000 }, () => {
    const { status, out } = runDemo("contend.rc");
    assert.equal(status, 0, out);
    assert.match(out, /Device or resource busy/);
    assert.match(out, /"THERMITE_DEVICE_IDS":"cpu-0"/);
  });
}
