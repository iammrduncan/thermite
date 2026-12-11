// The Thermite device abstraction as a tree. Each device a plugin probes
// becomes a directory under devices/, exposing exactly what the plugin can
// do for it — nothing here is invented, every file is one plugin call:
//
//   info      the probe's description of the device        probe()
//   status    the plugin's telemetry for it                telemetry()
//   drained   whether the plugin considers it quiescent    checkDrained()
//   use       exclusive: opening allocates the device and the first read
//             returns the environment a job gets on it; clunk releases
//                                                          allocate() / release()
//   measure   write a command, read the measured result    measure()
//
// Device files are read-only and owned by "thermite": sessions may read
// every one of them and write none, which is what the abstraction offers.

import os from "node:os";
import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import type { DevicePlugin } from "@thermite/core/plugin";
import { createBuiltinDevicePlugins } from "@thermite/runner";
import { Err } from "./errors.ts";
import { type Node, type OpenFile, StaticDir } from "./fs.ts";
import { DMEXCL, QTDIR, type Stat } from "./proto.ts";

// A plugin as the runner uses it: telemetry is an optional extension the
// built-in device plugins implement and the heartbeat consumes when present.
export type Plugin = DevicePlugin & { telemetry?: () => Promise<readonly DeviceTelemetry[]> };

// runMeasure performs one measurement and returns it encoded as a line.
type JobRunner = (
  deviceIds: readonly string[],
  command: readonly string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

const OWNER = "thermite";
const DIR_MODE = (0o555 | 0x80000000) >>> 0;
const READ_MODE = 0o444;
// Exclusive: one open at a time, which is what "the device is allocated" means.
// DMEXCL, not ownership, is what makes a use exclusive.
const USE_MODE = (0o444 | DMEXCL) >>> 0;

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

// A measurement without its own timeout is still bounded, so a hung command
// cannot wedge the device's measure file forever.
const MEASURE_TIMEOUT_MS = 600_000;

// One JSON object per line, the shape Thermite's own tools read from a
// measurement stream (runner's parseLastLineMetrics), so `cat` and a harness
// agree on what a device file says.
const line = (value: unknown): Uint8Array => utf8(`${JSON.stringify(value)}\n`);

// Device qid paths come from a range above any per-session store's counter
// (each MemFs counts from 1), so no client ever sees two files share a qid.
// The tree is built once per process, so the paths are also stable.
let nextDevicePath = 0x1_0000_0000_0000n;

const statOf = (name: string, mode: number, type: number): Stat => ({
  type: 0,
  dev: 0,
  qid: { path: nextDevicePath++, vers: 0, type },
  mode,
  atime: 0,
  mtime: 0,
  length: 0n,
  name,
  uid: OWNER,
  gid: OWNER,
  muid: OWNER,
});

// serve turns a produced value into an open file. The value is produced at
// open, so one open reads one stable answer however many times it is read.
const serve = async (produce: () => Promise<Uint8Array>): Promise<OpenFile> => {
  const data = await produce();
  return {
    iounit: 0,
    async read(off, count): Promise<Uint8Array> {
      const o = Number(off);
      if (o < 0 || o >= data.length) return new Uint8Array(0);
      return data.subarray(o, Math.min(o + count, data.length));
    },
    async write(): Promise<number> {
      throw Err.perm("device files are read-only");
    },
    async close(): Promise<void> {},
  };
};

// A file with no state between opens: each open calls the plugin anew.
class DeviceFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly produce: () => Promise<Uint8Array>;
  constructor(name: string, mode: number, produce: () => Promise<Uint8Array>) {
    this.stat = statOf(name, mode, 0);
    this.produce = produce;
  }
  open(): Promise<OpenFile> {
    return serve(this.produce);
  }
  wstat(): void {
    throw Err.perm("device files are read-only");
  }
}

// use allocates the device for as long as the fid is open. The engine's
// exclusive-open rule admits one fid at a time; this handle's close is the
// release. The first read returns the environment a job is given on the device.
class UseFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly allocate: () => Promise<{
    env: Readonly<Record<string, string>>;
    release(): Promise<void>;
  }>;
  constructor(allocate: UseFile["allocate"]) {
    this.stat = statOf("use", USE_MODE, 0x20);
    this.allocate = allocate;
  }
  async open(): Promise<OpenFile> {
    const alloc = await this.allocate();
    const data = line(alloc.env);
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await alloc.release();
    };
    return {
      iounit: 0,
      async read(off, count): Promise<Uint8Array> {
        const o = Number(off);
        if (o < 0 || o >= data.length) return new Uint8Array(0);
        return data.subarray(o, Math.min(o + count, data.length));
      },
      async write(): Promise<number> {
        throw Err.perm("use is read to learn a job's environment");
      },
      close: release,
    };
  }
  wstat(): void {
    throw Err.perm("use is not written through wstat");
  }
}

// measure takes one write, a JSON object {"command": [...], "timeoutMs": n},
// and answers reads with the measurement's result once it has finished. The
// measurement belongs to the device, not the fid: the Plan 9 idiom writes
// with a redirect (a clunk) and reads from a fresh open, so a clunk lets it
// run — a torn-down connection or the timeout is what stops it.
class MeasureFile implements Node {
  readonly dir = undefined;
  readonly stat: Stat;
  private readonly run: JobRunner;
  private readonly deviceId: string;
  // The measurement in flight, if any, and the result of the last one.
  private running = false;
  private result: Promise<Uint8Array> | undefined;
  constructor(deviceId: string, run: JobRunner) {
    this.stat = statOf("measure", 0o666, 0);
    this.deviceId = deviceId;
    this.run = run;
  }
  async open(): Promise<OpenFile> {
    const file = this;
    // The measurement this open started, if any: closing this handle
    // abandons it, the way closing a device file releases the device.
    let ac: AbortController | undefined;
    return {
      iounit: 0,
      // Before any command the file is empty. Once one is written, a read
      // waits for the measurement to finish and answers with its result;
      // the result then stays readable until the next command.
      async read(off, count, signal): Promise<Uint8Array> {
        const settled = file.result;
        if (!settled) return new Uint8Array(0);
        const data = await settled;
        signal.throwIfAborted();
        const o = Number(off);
        if (o < 0 || o >= data.length) return new Uint8Array(0);
        return data.subarray(o, Math.min(o + count, data.length));
      },
      // The write only hands over the command: a measurement can run for a
      // long time, and the client learns its outcome by reading. One without
      // its own timeout still cannot hang the device forever.
      async write(_off, data): Promise<number> {
        if (file.running) throw Err.inUse(`a measurement is already running on ${file.deviceId}`);
        const spec = parseMeasure(new TextDecoder().decode(data));
        file.running = true;
        ac = new AbortController();
        const run = file
          .run([file.deviceId], spec.command, spec.timeoutMs ?? MEASURE_TIMEOUT_MS, ac.signal)
          .finally(() => {
            file.running = false;
          });
        // An abandoned run may never be read; mark its rejection handled while
        // leaving the stored promise to reject for a reader that does come.
        void run.catch(() => {});
        file.result = run;
        return data.length;
      },
      async close(): Promise<void> {},
      abort(): void {
        ac?.abort();
      },
    };
  }
  wstat(): void {
    throw Err.perm("measure is written by writing a command to it");
  }
}

export const parseMeasure = (text: string): { command: string[]; timeoutMs?: number } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Err.badArg("measure takes a JSON object with a command array");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw Err.badArg("measure takes a JSON object with a command array");
  }
  const { command, timeoutMs } = parsed as { command?: unknown; timeoutMs?: unknown };
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((c) => typeof c === "string")
  ) {
    throw Err.badArg("measure.command must be a non-empty array of strings");
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || timeoutMs <= 0)) {
    throw Err.badArg("measure.timeoutMs must be a positive number of milliseconds");
  }
  return {
    command: command as string[],
    timeoutMs: typeof timeoutMs === "number" ? timeoutMs : undefined,
  };
};

const jobId = (): string =>
  `9p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const deviceDir = (plugin: Plugin, info: DeviceInfo): Node => {
  const id = info.id;
  const telemetry = async (): Promise<DeviceTelemetry | undefined> =>
    plugin.telemetry ? (await plugin.telemetry()).find((t) => t.id === id) : undefined;
  const entries: readonly Node[] = [
    new DeviceFile("info", READ_MODE, async () => line({ ...info, plugin: plugin.id })),
    new DeviceFile("status", READ_MODE, async () => line({ id, ...(await telemetry()) })),
    new DeviceFile("drained", READ_MODE, async () => line(await plugin.checkDrained([id]))),
    new UseFile(() => plugin.allocate([id], jobId())),
    new MeasureFile(id, async (deviceIds, command, timeoutMs, signal) => {
      const result = await plugin.measure(
        {
          jobId: jobId(),
          deviceIds: [...deviceIds],
          workDir: os.tmpdir(),
          command: [...command],
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        signal ?? new AbortController().signal,
      );
      return line({ id, ...result });
    }),
  ];
  return new StaticDir(statOf(id, DIR_MODE, QTDIR), entries);
};

// A clearly labelled synthetic device, for showing the tree's shape where
// there is no hardware to probe. It is off unless explicitly asked for.
export const createDemoDevicePlugin = (): Plugin => ({
  id: "device-demo",
  version: "0.0.0",
  async probe() {
    return [
      {
        id: "demo-0",
        kind: "demo",
        name: "Thermite 9P demo GPU",
        memoryBytes: 8 << 30,
        capabilities: ["gpu", "demo"],
      },
    ];
  },
  async allocate(ids) {
    return {
      deviceIds: [...ids],
      env: { THERMITE_DEVICE_IDS: ids.join(","), CUDA_VISIBLE_DEVICES: "7" },
      async release(): Promise<void> {},
    };
  },
  async checkDrained() {
    return { drained: true, detail: "a demo device never runs a real job" };
  },
  async measure(spec) {
    // Measure the shape, not the hardware: a fixed answer that lets a
    // mounted tree's measurement path be followed end to end.
    void spec;
    return { ok: true, metrics: { time_ms: 17, score: 0.99 }, exitCode: 0 };
  },
  async telemetry() {
    const t = Date.now() / 1000;
    return [
      {
        id: "demo-0",
        utilizationPct: 40 + Math.round(30 * Math.sin(t / 5)),
        temperatureC: 42 + Math.round(8 * Math.sin(t / 11)),
        memoryUsedBytes: 1 << 26,
        drained: true,
      },
    ];
  },
});

export type DeviceTreeOptions = {
  // The plugins to serve. By default the runner's own, which probe this
  // machine's CPU, CUDA GPUs and (on macOS) Metal hardware.
  readonly plugins?: readonly Plugin[];
  // Add the labelled demo device rather than replacing the hardware plugins.
  readonly demo?: boolean;
  // Serve only these device ids; by default every device the plugins probe.
  readonly deviceIds?: readonly string[];
};

// buildDeviceTree makes the devices/ directory: one entry per device the
// plugins find, as they find them now.
export const buildDeviceTree = async (opts: DeviceTreeOptions = {}): Promise<Node> => {
  const wanted = new Set((opts.deviceIds ?? []).map((id) => id.trim()).filter(Boolean));
  const plugins: readonly Plugin[] = [
    ...(opts.plugins ?? createBuiltinDevicePlugins()),
    ...(opts.demo ? [createDemoDevicePlugin()] : []),
  ];
  const entries: Node[] = [];
  for (const plugin of plugins) {
    for (const info of await plugin.probe()) {
      if (wanted.size > 0 && !wanted.has(info.id)) continue;
      entries.push(deviceDir(plugin, info));
    }
  }
  return new StaticDir(statOf("devices", DIR_MODE, QTDIR), entries);
};
