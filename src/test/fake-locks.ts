// The browser's Web Locks for tests that run where there are none (jsdom, Node 22): requests in order, "shared" together, "exclusive"
// alone, a waiting request given up through its signal. One manager is one browser: every tab in a test shares it, as real tabs do.
interface Request {
  mode: LockMode;
  start: () => void;
}

export function createFakeLocks(): Pick<LockManager, "request"> {
  const queues = new Map<string, { held: Request[]; waiting: Request[] }>();
  const advance = (name: string) => {
    const queue = queues.get(name)!;
    while (queue.waiting.length > 0) {
      const next = queue.waiting[0]!;
      const free =
        queue.held.length === 0 ||
        (next.mode === "shared" && queue.held.every((held) => held.mode === "shared"));
      if (!free) return;
      queue.held.push(queue.waiting.shift()!);
      next.start();
    }
  };
  const request = (name: string, options: LockOptions, work: (lock: Lock) => unknown) =>
    new Promise((resolve, reject) => {
      const { mode = "exclusive", signal } = options;
      const queue = queues.get(name) ?? { held: [], waiting: [] };
      queues.set(name, queue);
      const aborted = () => new DOMException("The request was aborted.", "AbortError");
      if (signal?.aborted) return reject(aborted());
      const giveUp = () => {
        queue.waiting = queue.waiting.filter((waiting) => waiting !== mine);
        reject(aborted());
        advance(name);
      };
      const mine: Request = {
        mode,
        start: () => {
          signal?.removeEventListener("abort", giveUp);
          void Promise.resolve()
            .then(() => work({ name, mode }))
            .then(resolve, reject)
            .finally(() => {
              queue.held = queue.held.filter((held) => held !== mine);
              advance(name);
            });
        },
      };
      signal?.addEventListener("abort", giveUp);
      queue.waiting.push(mine);
      advance(name);
    });
  return { request } as unknown as Pick<LockManager, "request">;
}

/** Gives this test's browser locks of its own, or takes them away (null). */
export function installLocks(locks: Pick<LockManager, "request"> | null = createFakeLocks()) {
  Object.defineProperty(globalThis.navigator, "locks", {
    configurable: true,
    value: locks ?? undefined,
  });
}
