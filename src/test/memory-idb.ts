// A small in-memory IndexedDB (open with versions and upgrades, keyed object stores, get/getAll/put/delete/clear, transactions that
// complete when their requests are done). It is a stand-in for the BROWSER only: the vendored SDK's real OfflineQueue and outbox run
// on top of it unchanged. Just what the SDK's queue uses; nothing is shared between instances.
type Store = { keyPath: string; data: Map<unknown, unknown> };
type Record = { version: number; stores: Map<string, Store> };

const keyOf = (value: unknown, path: string) =>
  path.split(".").reduce<unknown>((v, part) => (v as Record2)?.[part], value);
type Record2 = { [key: string]: unknown };

export function createMemoryIdb() {
  const dbs = new Map<string, Record>();
  /**
   * What this browser's storage refuses to do. A failed delete aborts its transaction, so every row is still there. "answer": a write
   * is kept, but reported as failed.
   */
  const refuse = { clear: false, read: false, write: false, answer: false, deleteDatabase: false };
  const connection = (record: Record) => ({
    onversionchange: null as null | (() => void),
    objectStoreNames: { contains: (name: string) => record.stores.has(name) },
    createObjectStore(name: string, { keyPath }: { keyPath?: string } = {}) {
      record.stores.set(name, { keyPath: keyPath ?? "", data: new Map() });
    },
    close() {},
    transaction(names: string | string[], mode: string) {
      let pending = 0;
      let finished = false;
      const tx: Record2 & {
        oncomplete?: () => void;
        onabort?: () => void;
        onerror?: () => void;
      } = {
        abort() {
          if (finished) return;
          finished = true;
          setTimeout(() => tx.onabort?.(), 0);
        },
        objectStore(name: string) {
          const store = record.stores.get(name);
          if (!store || !([] as string[]).concat(names).includes(name))
            throw new Error("NotFoundError");
          const request = (run: () => unknown) => {
            const req: { result?: unknown; onsuccess?: () => void } = {};
            pending += 1;
            setTimeout(() => {
              req.result = run();
              req.onsuccess?.();
              pending -= 1;
              check();
            }, 0);
            return req;
          };
          /** A request that fails. It stays pending, so the transaction cannot complete; the caller aborts it. */
          const failed = () => {
            pending += 1;
            setTimeout(() => tx.onerror?.(), 0);
            return {};
          };
          const write = () => {
            if (mode !== "readwrite") throw new Error("ReadOnlyError");
          };
          return {
            get: (key: unknown) => request(() => structuredClone(store.data.get(key))),
            getAll: () =>
              refuse.read
                ? failed()
                : request(() => [...store.data.values()].map((v) => structuredClone(v))),
            put: (value: unknown, key?: unknown) => {
              write();
              if (refuse.write) return failed();
              return request(() => {
                store.data.set(
                  store.keyPath ? keyOf(value, store.keyPath) : key,
                  structuredClone(value),
                );
              });
            },
            delete: (key: unknown) => {
              write();
              return request(() => store.data.delete(key));
            },
            clear: () => {
              write();
              return refuse.clear ? failed() : request(() => store.data.clear());
            },
          };
        },
      };
      function check() {
        if (finished || pending > 0) return;
        setTimeout(() => {
          if (finished || pending > 0) return;
          finished = true;
          if (refuse.answer && mode === "readwrite") tx.onabort?.();
          else tx.oncomplete?.();
        }, 0);
      }
      setTimeout(check, 0);
      return tx;
    },
  });
  const factory = {
    open(name: string, version?: number) {
      const req: Record2 & {
        result?: unknown;
        transaction?: unknown;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
      } = {};
      setTimeout(() => {
        let record = dbs.get(name);
        if (!record) {
          record = { version: 0, stores: new Map() };
          dbs.set(name, record);
        }
        if (version !== undefined && version > record.version) {
          req.result = connection(record);
          req.transaction = { abort() {} };
          req.onupgradeneeded?.();
          record.version = version;
        }
        req.result = connection(record);
        req.onsuccess?.();
      }, 0);
      return req;
    },
    deleteDatabase(name: string) {
      const req: { onsuccess?: () => void; onerror?: () => void } = {};
      setTimeout(() => {
        if (refuse.deleteDatabase) return req.onerror?.();
        dbs.delete(name);
        req.onsuccess?.();
      }, 0);
      return req;
    },
    databases: async () => [...dbs.keys()].map((name) => ({ name })),
  };
  return {
    factory: factory as unknown as IDBFactory,
    refuse,
    names: () => [...dbs.keys()],
    /** Seeds a database exactly as an older SDK left it: version 1, a `reports` store only, rows with no enrollment reference. */
    seedVersion1(name: string, rows: { report: { id: string } }[]) {
      const store: Store = {
        keyPath: "report.id",
        data: new Map(rows.map((r) => [r.report.id, structuredClone(r)])),
      };
      dbs.set(name, { version: 1, stores: new Map([["reports", store]]) });
    },
    rows(name: string) {
      return [...(dbs.get(name)?.stores.get("reports")?.data.values() ?? [])] as Record2[];
    },
    /** The keys in the SDK's second store, where the app also keeps its "a delete was asked for" mark. */
    notes: (name: string) => [...(dbs.get(name)?.stores.get("migrations")?.data.keys() ?? [])],
    version: (name: string) => dbs.get(name)?.version,
  };
}
