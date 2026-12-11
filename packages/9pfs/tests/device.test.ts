import assert from "node:assert/strict";
import test from "node:test";
import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import { buildDeviceTree, type Plugin, parseMeasure } from "../src/device.ts";
import { Session } from "../src/engine.ts";
import { MemFs, type Node } from "../src/fs.ts";
import { encode, type Msg, NOFID, NOTAG, QTDIR, R, T } from "../src/proto.ts";

// A device plugin that records every call, so a test can assert which plugin
// operation a file turned into.
const fakePlugin = (
  id: string,
  devices: readonly DeviceInfo[],
  opts: { busy?: boolean; telemetry?: readonly DeviceTelemetry[] } = {},
): { plugin: Plugin; calls: string[]; releases: () => number } => {
  const calls: string[] = [];
  let releases = 0;
  const plugin: Plugin = {
    id,
    version: "0.0.0",
    async probe() {
      calls.push("probe");
      return devices;
    },
    async allocate(ids) {
      calls.push(`allocate:${ids.join(",")}`);
      return {
        deviceIds: [...ids],
        env: { THERMITE_DEVICE_IDS: ids.join(","), FAKE_DEVICE: "1" },
        async release() {
          releases += 1;
          calls.push("release");
        },
      };
    },
    async checkDrained(ids) {
      calls.push(`drained:${ids.join(",")}`);
      return opts.busy ? { drained: false, detail: "device allocated" } : { drained: true };
    },
    async measure(spec) {
      calls.push(`measure:${spec.command.join(" ")}`);
      return { ok: true, metrics: { time_ms: 42 }, exitCode: 0 };
    },
  };
  if (opts.telemetry) plugin.telemetry = async () => opts.telemetry ?? [];
  return { plugin, calls, releases: () => releases };
};

// For assertion messages: a reply's qid paths are bigints, which JSON cannot show.
const show = (m: Msg): string =>
  JSON.stringify(m, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));

// Mount a tree on a session with no transport, answering each request by tag.
const mount = (root: Node): { ask: (m: Msg) => Promise<Msg>; session: Session } => {
  let nextTag = 0;
  const waiters = new Map<number, (m: Msg) => void>();
  const session = new Session({
    root,
    store: new MemFs(),
    send: (m) => {
      const w = waiters.get(m.tag);
      if (w) {
        waiters.delete(m.tag);
        w(m);
      }
    },
  });
  const ask = (m: Msg): Promise<Msg> => {
    const tag = m.tag === NOTAG ? NOTAG : ++nextTag;
    const reply = new Promise<Msg>((resolve) => waiters.set(tag, resolve));
    session.input(encode({ ...m, tag } as Msg));
    return reply;
  };
  return { ask, session };
};

// Walk to a path and open it for reading, through the fids a client would use.
const read = async (
  h: { ask: (m: Msg) => Promise<Msg> },
  path: readonly string[],
): Promise<string> => {
  const w = await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: [...path] });
  assert.equal(w.type, R.walk, `walk ${path.join("/")}: ${show(w)}`);
  const o = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(o.type, R.open, `open ${path.join("/")}: ${show(o)}`);
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 4096 });
  await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  assert.equal(r.type, R.read, `read ${path.join("/")}: ${show(r)}`);
  return r.type === R.read ? new TextDecoder().decode(r.data) : "";
};

const attached = async (
  root: Node,
): Promise<{ ask: (m: Msg) => Promise<Msg>; session: Session }> => {
  const h = mount(root);
  const v = await h.ask({ type: T.version, tag: NOTAG, msize: 8192, version: "9P2000" });
  assert.equal(v.type, R.version);
  const a = await h.ask({
    type: T.attach,
    tag: 0,
    fid: 1,
    afid: NOFID,
    uname: "cptaffe",
    aname: "",
  });
  assert.equal(a.type, R.attach);
  return h;
};

const GPU: DeviceInfo = {
  id: "gpu-0",
  kind: "cuda",
  name: "Fake GPU",
  memoryBytes: 1 << 30,
  capabilities: ["gpu"],
};

test("the tree lists every device the plugins probe, and nothing else", async () => {
  const a = fakePlugin("device-a", [GPU]);
  const b = fakePlugin("device-b", [{ id: "cpu-0", kind: "cpu", name: "Fake CPU" }]);
  const root = await buildDeviceTree({ plugins: [a.plugin, b.plugin] });
  assert.deepEqual(
    root.dir?.children().map((d) => d.stat.name),
    ["gpu-0", "cpu-0"],
  );
  assert.ok(root.dir?.children().every((d) => d.stat.qid.type & QTDIR));
});

test("info and status are the probe and the telemetry; drained is checkDrained", async () => {
  const gpu = fakePlugin("device-fake", [GPU], {
    telemetry: [{ id: "gpu-0", utilizationPct: 37, temperatureC: 61, drained: true }],
  });
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));
  const info = JSON.parse(await read(h, ["gpu-0", "info"]));
  assert.deepEqual(
    [info.id, info.kind, info.name, info.plugin],
    ["gpu-0", "cuda", "Fake GPU", "device-fake"],
  );
  const status = JSON.parse(await read(h, ["gpu-0", "status"]));
  assert.deepEqual([status.id, status.utilizationPct, status.temperatureC], ["gpu-0", 37, 61]);
  const drained = JSON.parse(await read(h, ["gpu-0", "drained"]));
  assert.equal(drained.drained, true);
  assert.deepEqual(
    gpu.calls,
    ["probe", "drained:gpu-0"],
    "the tree probes once; only drained is its own plugin call",
  );
});

test("a busy device reports why it is not drained", async () => {
  const gpu = fakePlugin("device-fake", [GPU], { busy: true });
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));
  const drained = JSON.parse(await read(h, ["gpu-0", "drained"]));
  assert.deepEqual(drained, { drained: false, detail: "device allocated" });
});

test("use is exclusive: opening allocates, reading gives the job environment, clunk releases", async () => {
  const gpu = fakePlugin("device-fake", [GPU]);
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));

  const walked = await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "use"] });
  assert.equal(walked.type, R.walk);
  // An exclusive file's qid carries QTEXCL, and its mode DMEXCL
  if (walked.type !== R.walk) throw new Error("expected a walk");
  const qid = walked.wqid[1];
  assert.ok(qid);
  assert.equal(qid.type & 0x20, 0x20, "use carries QTEXCL");

  const open = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 0 });
  assert.equal(open.type, R.open);
  assert.equal(gpu.releases(), 0, "opening allocates and holds");
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 4096 });
  const env = JSON.parse(r.type === R.read ? new TextDecoder().decode(r.data) : "");
  assert.deepEqual(env, { THERMITE_DEVICE_IDS: "gpu-0", FAKE_DEVICE: "1" });

  // While held, a second fid cannot have the device
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 3, wname: ["gpu-0", "use"] });
  const busy = await h.ask({ type: T.open, tag: 0, fid: 3, mode: 0 });
  assert.equal(busy.type, R.error);
  assert.match(busy.type === R.error ? busy.ename : "", /^Device or resource busy/);

  const clunk = await h.ask({ type: T.clunk, tag: 0, fid: 2 });
  assert.equal(clunk.type, R.clunk);
  assert.equal(gpu.releases(), 1, "clunking the holder released the device");

  // and it is available again
  const again = await h.ask({ type: T.open, tag: 0, fid: 3, mode: 0 });
  assert.equal(again.type, R.open);
  assert.deepEqual(
    gpu.calls.filter((c) => /^(allocate|release)/.test(c)),
    ["allocate:gpu-0", "release", "allocate:gpu-0"],
  );
});

test("device files cannot be written or changed", async () => {
  const gpu = fakePlugin("device-fake", [GPU]);
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "info"] });
  const write = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 1 });
  assert.equal(write.type, R.error);
  assert.equal(write.type === R.error ? write.ename : "", "Permission denied");
});

test("measure runs the written command on the device and reads back its result", async () => {
  const gpu = fakePlugin("device-fake", [GPU]);
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "measure"] });
  const o = await h.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  assert.equal(o.type, R.open);
  // Before a command the file is empty
  const empty = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 4096 });
  assert.equal(empty.type === R.read && empty.data.length, 0);
  const cmd = JSON.stringify({ command: ["bench", "--size", "64"], timeoutMs: 5000 });
  const w = await h.ask({
    type: T.write,
    tag: 0,
    fid: 2,
    offset: 0n,
    data: new TextEncoder().encode(cmd),
  });
  assert.equal(w.type, R.write, show(w));
  const r = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 4096 });
  const result = JSON.parse(r.type === R.read ? new TextDecoder().decode(r.data) : "");
  assert.deepEqual(result, { id: "gpu-0", ok: true, metrics: { time_ms: 42 }, exitCode: 0 });
  assert.equal(gpu.calls[gpu.calls.length - 1], "measure:bench --size 64");
  // The result stays readable
  const again = await h.ask({ type: T.read, tag: 0, fid: 2, offset: 0n, count: 4096 });
  assert.equal(again.type === R.read && again.data.length, r.type === R.read ? r.data.length : -1);
});

test("a malformed measure command is refused without reaching the plugin", async () => {
  const gpu = fakePlugin("device-fake", [GPU]);
  const h = await attached(await buildDeviceTree({ plugins: [gpu.plugin] }));
  await h.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "measure"] });
  await h.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  const w = await h.ask({
    type: T.write,
    tag: 0,
    fid: 2,
    offset: 0n,
    data: new TextEncoder().encode("not json"),
  });
  assert.equal(w.type, R.error);
  assert.match(w.type === R.error ? w.ename : "", /^Invalid argument/);
  assert.equal(gpu.calls.includes("measure"), false);
});

test("parseMeasure accepts a command with an optional timeout and refuses the rest", () => {
  assert.deepEqual(parseMeasure('{"command":["a","b"]}'), {
    command: ["a", "b"],
    timeoutMs: undefined,
  });
  assert.deepEqual(parseMeasure('{"command":["a"],"timeoutMs":10}'), {
    command: ["a"],
    timeoutMs: 10,
  });
  for (const bad of [
    "",
    "[]",
    '{"command":[]}',
    '{"command":[1]}',
    '{"command":["a"],"timeoutMs":-1}',
  ]) {
    assert.throws(() => parseMeasure(bad), /.*/, bad);
  }
});

test("the built-in plugins can be served, and find at least a CPU", async () => {
  const root = await buildDeviceTree();
  const names = root.dir?.children().map((d) => d.stat.name) ?? [];
  assert.ok(names.includes("cpu-0"), `devices: ${names.join(", ")}`);
});

test("the demo device is added to the probed hardware, not a replacement for it", async () => {
  const root = await buildDeviceTree({ demo: true });
  const names = root.dir?.children().map((d) => d.stat.name) ?? [];
  assert.ok(names.includes("cpu-0"), `devices: ${names.join(", ")}`);
  assert.ok(names.includes("demo-0"), `devices: ${names.join(", ")}`);
});

test("every device file has a distinct qid path", async () => {
  const a = fakePlugin("device-a", [GPU]);
  const b = fakePlugin("device-b", [{ id: "cpu-0", kind: "cpu", name: "Fake CPU" }]);
  const root = await buildDeviceTree({ plugins: [a.plugin, b.plugin] });
  const paths = new Set<string>();
  for (const dev of root.dir?.children() ?? []) {
    paths.add(dev.stat.qid.path.toString());
    for (const f of dev.dir?.children() ?? []) paths.add(f.stat.qid.path.toString());
  }
  assert.equal(paths.size, 12, "two device dirs + ten files, no shared qid path");
});

test("a measurement survives the write fid's clunk and stops when its session is torn down", async () => {
  let aborted = false;
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const slow: Plugin = {
    id: "device-slow",
    version: "0.0.0",
    async probe() {
      return [GPU];
    },
    async allocate() {
      return { deviceIds: ["gpu-0"], env: {}, async release() {} };
    },
    async checkDrained() {
      return { drained: true };
    },
    // Runs until it is told to finish, and records being told to stop.
    measure(_spec, signal): Promise<{ ok: boolean; exitCode: number }> {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          aborted = true;
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
        void gate.then(() => resolve({ ok: true, exitCode: 0 }));
      });
    },
  };
  const tree = await buildDeviceTree({ plugins: [slow] });
  const cmd = new TextEncoder().encode(JSON.stringify({ command: ["bench"] }));
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  // The Plan 9 idiom: `echo ... > measure` clunks the write fd before `cat`
  // reopens it — the measurement must survive that clunk.
  const a = await attached(tree);
  await a.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "measure"] });
  await a.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  const w = await a.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: cmd });
  assert.equal(w.type, R.write, show(w));
  await a.ask({ type: T.clunk, tag: 0, fid: 2 });
  finish();
  await tick();
  assert.equal(aborted, false, "a clunk leaves the measurement running");

  // A torn-down connection stops the measurement its open fid was holding.
  const b = await attached(tree);
  await b.ask({ type: T.walk, tag: 0, fid: 1, newfid: 2, wname: ["gpu-0", "measure"] });
  await b.ask({ type: T.open, tag: 0, fid: 2, mode: 2 });
  const w2 = await b.ask({ type: T.write, tag: 0, fid: 2, offset: 0n, data: cmd });
  assert.equal(w2.type, R.write, show(w2));
  b.session.close();
  await tick();
  assert.equal(aborted, true, "the session teardown aborted the measurement");
});
