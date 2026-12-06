import assert from "node:assert/strict";
import test from "node:test";
import { type Clock, createSystemClock, createTaskScope } from "../src/lib/task-scope.ts";

function createFakeClock(initialNow = 100_000) {
  let current = initialNow;
  const waiters: Array<{
    wakeAt: number;
    resolve: (ok: boolean) => void;
    cleanup: () => void;
  }> = [];

  const clock: Clock = {
    now: () => current,
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const entry = {
          wakeAt: current + Math.max(0, ms),
          resolve,
          cleanup: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = () => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(false);
        };
        waiters.push(entry);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };

  async function advance(ms: number) {
    current += ms;
    const ready = waiters.filter((w) => w.wakeAt <= current);
    for (const w of ready) {
      const idx = waiters.indexOf(w);
      if (idx >= 0) waiters.splice(idx, 1);
      w.cleanup();
      w.resolve(true);
    }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  return { clock, advance, pendingWaiters: () => waiters.length };
}

test("TaskScope: fork propagates abort, auto-detaches closed children, and awaits settlement", async () => {
  const root = createTaskScope({ label: "root" });
  let detached = false;
  const child = root.fork("child");
  const grand = child.fork("grand");

  let settled = false;
  void grand.spawn("work", async (sig) => {
    await new Promise<void>((resolve) => {
      sig.addEventListener(
        "abort",
        () => {
          settled = true;
          resolve();
        },
        { once: true },
      );
    });
  });

  // Closing an independent short-lived child auto-detaches without affecting root.
  const short = createTaskScope({
    label: "short",
    parent: root.signal,
    onDetach: () => {
      detached = true;
    },
  });
  await short.close();
  assert.equal(detached, true);
  assert.equal(short.closed, true);
  assert.equal(root.closed, false);

  // Closing root aborts child + grandchild and awaits all tasks.
  await Promise.all([root.close("shutdown"), root.close("duplicate")]);
  assert.equal(root.closed, true);
  assert.equal(child.closed, true);
  assert.equal(grand.closed, true);
  assert.equal(settled, true);

  // Spawning on a closed scope is a safe no-op.
  let ranAfterClose = false;
  await root.spawn("after", async () => {
    ranAfterClose = true;
  });
  assert.equal(ranAfterClose, false);
});

test("TaskScope: spawn routes errors to onError without unhandledRejection", async () => {
  const root = createTaskScope({ label: "err-root" });
  const errors: unknown[] = [];
  await root.spawn(
    "boom",
    async () => {
      throw new Error("expected boom");
    },
    { onError: (e) => errors.push(e) },
  );
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /expected boom/);
  await root.close();
});

test("TaskScope: interval runs non-overlapping ticks on fake Clock and stops cleanly on close", async () => {
  const fake = createFakeClock(1_000);
  const root = createTaskScope({ label: "tick-root", clock: fake.clock });
  const ticks: number[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let releaseTick: (() => void) | undefined;

  root.interval("poller", 5_000, async () => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    ticks.push(fake.clock.now());
    await new Promise<void>((r) => {
      releaseTick = r;
    });
    inFlight -= 1;
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(ticks.length, 0);

  await fake.advance(5_000);
  assert.deepEqual(ticks, [6_000]);
  assert.equal(inFlight, 1);

  // Advancing while tick 1 is still in flight must NOT overlap a second tick.
  await fake.advance(10_000);
  assert.deepEqual(ticks, [6_000]);
  assert.equal(maxConcurrent, 1);

  // Finish tick 1 -> schedules next sleep for 5_000ms.
  const rel1 = releaseTick as (() => void) | undefined;
  rel1?.();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  await fake.advance(5_000);
  assert.deepEqual(ticks, [6_000, 21_000]);
  const rel2 = releaseTick as (() => void) | undefined;
  rel2?.();
  await new Promise((r) => setImmediate(r));

  await root.close("done");
  assert.equal(fake.pendingWaiters(), 0);
  await fake.advance(20_000);
  assert.deepEqual(ticks, [6_000, 21_000]);
});

test("createSystemClock sleep resolves true on completion and false on abort", async () => {
  const clock = createSystemClock();
  const t0 = clock.now();
  // Hold a short ref'd keepalive because createSystemClock().sleep() calls timer.unref()
  // so background intervals never prevent Node from exiting cleanly.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    assert.equal(await clock.sleep(10), true);
    assert.ok(clock.now() >= t0);
  } finally {
    clearTimeout(keepAlive);
  }

  const ac = new AbortController();
  const p = clock.sleep(10_000, ac.signal);
  ac.abort();
  assert.equal(await p, false);
});
