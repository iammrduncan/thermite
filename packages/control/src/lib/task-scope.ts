export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<boolean>;
}

export function createSystemClock(): Clock {
  return {
    now: () => Date.now(),
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve(false);
        };
        const timer = setTimeout(
          () => {
            signal?.removeEventListener("abort", onAbort);
            resolve(true);
          },
          Math.max(0, ms),
        );
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export interface TaskScope {
  readonly label: string;
  readonly signal: AbortSignal;
  readonly closed: boolean;
  fork(label: string): TaskScope;
  spawn(
    label: string,
    fn: (signal: AbortSignal) => Promise<void>,
    opts?: Readonly<{ onError?: (err: unknown) => void }>,
  ): Promise<void>;
  interval(
    label: string,
    ms: number,
    fn: (signal: AbortSignal) => Promise<void>,
    opts?: Readonly<{ immediate?: boolean; onError?: (err: unknown) => void }>,
  ): void;
  close(reason?: string): Promise<void>;
}

export function createTaskScope(opts: {
  readonly label: string;
  readonly clock?: Clock;
  readonly parent?: AbortSignal;
  readonly onDetach?: () => void;
}): TaskScope {
  const clock = opts.clock ?? createSystemClock();
  const ac = new AbortController();
  const children = new Set<TaskScope>();
  const tasks = new Set<Promise<void>>();
  let closing: Promise<void> | null = null;
  let detached = false;

  const detach = () => {
    if (detached) return;
    detached = true;
    opts.parent?.removeEventListener("abort", onParentAbort);
    opts.onDetach?.();
  };
  const onParentAbort = () => {
    void scope.close("parent_aborted");
  };
  if (opts.parent) {
    if (opts.parent.aborted) ac.abort(opts.parent.reason ?? "parent_aborted");
    else opts.parent.addEventListener("abort", onParentAbort, { once: true });
  }

  const scope: TaskScope = {
    label: opts.label,
    signal: ac.signal,
    get closed() {
      return ac.signal.aborted || closing !== null;
    },
    fork(label) {
      const child = createTaskScope({
        label: `${opts.label}/${label}`,
        clock,
        parent: ac.signal,
        onDetach: () => {
          children.delete(child);
        },
      });
      if (!scope.closed) children.add(child);
      return child;
    },
    spawn(_label, fn, spawnOpts) {
      if (scope.closed) return Promise.resolve();
      const p: Promise<void> = Promise.resolve()
        .then(() => fn(ac.signal))
        .catch((err) => {
          spawnOpts?.onError?.(err);
        })
        .finally(() => {
          tasks.delete(p);
        });
      tasks.add(p);
      return p;
    },
    interval(label, ms, fn, intOpts) {
      if (scope.closed) return;
      void scope.spawn(
        label,
        async (sig) => {
          if (intOpts?.immediate && !sig.aborted) {
            try {
              await fn(sig);
            } catch (err) {
              intOpts.onError?.(err);
            }
          }
          while (!sig.aborted) {
            const ok = await clock.sleep(ms, sig);
            if (!ok || sig.aborted) break;
            try {
              await fn(sig);
            } catch (err) {
              intOpts?.onError?.(err);
            }
          }
        },
        intOpts,
      );
    },
    close(reason = "closed") {
      if (!closing) {
        detach();
        if (!ac.signal.aborted) ac.abort(reason);
        const childCloses = [...children].map((c) => c.close(reason));
        children.clear();
        closing = Promise.allSettled([...childCloses, ...tasks]).then(() => undefined);
      }
      return closing;
    },
  };
  return scope;
}
