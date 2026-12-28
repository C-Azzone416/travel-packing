// The app's hold on an account's outbox: who may touch it when, and what a delete really came to. The SDK's outbox lives in one tab and
// knows nothing of the others, but its database is shared by all of them. Two things make that safe:
//   - A Web Lock per account, held across tabs by the browser. Sending one report and saving one hold it together with each other;
//     deleting holds it alone. So no report is on its way, about to go or being saved while a delete runs, and the other way round.
//   - A mark, "a delete was asked for", in the SAME database as the reports. It is written before anything else, and it goes in the
//     one transaction that removes the reports: both happen or neither does. Every tab and every later page load reads it there.
// Just before a report goes out, under the lock, it must still be in the database with no mark beside it. A tab holding an older copy
// of the list therefore sends nothing that was deleted. Whatever cannot be read or locked is not sent.
// feedback-outbox-guard

import type { DurableFeedback, OutboxStatus } from "@masra91/framebriar/browser/durable-feedback";
import type { OfflineQueue } from "@masra91/framebriar/browser/queue";
import { ACCOUNT_DB_PREFIX, accountScope, deleteAccountOutbox } from "./account-scope";
import type { createProxySend } from "./delivery";

/**
 * Why unsent reports are not (known to be) deleted. "kept": they are still here, and nothing sends them. "unknown": this browser cannot
 * say, and nothing sends them. "failed": not even the wish to delete them could be stored, so nothing holds them back outside this page.
 */
export type DeleteFailure = "kept" | "unknown" | "failed";
export type DeleteOutcome = "deleted" | DeleteFailure;

export type SendReport = ReturnType<typeof createProxySend>;

/** The outbox as the app uses it: the SDK's, with saving, sending and deleting guarded. */
export interface Outbox extends Pick<
  DurableFeedback,
  "status" | "subscribe" | "enqueue" | "start" | "resume" | "stop"
> {
  /** Asks for everything now in the outbox to be deleted, and does it. `stored` runs once the wish is stored. Never rejects. */
  clear(stored?: () => void): Promise<DeleteOutcome>;
  /**
   * Finishes a delete asked for earlier, here or in another tab. With none stored it deletes nothing, and reports that are still here
   * are then "failed" unless this tab knows the delete was stored (so it was finished, and they came later). Never rejects.
   */
  finishDelete(stored?: () => void): Promise<DeleteOutcome>;
  /** Whether a delete was asked for and has not happened. Rejects when the storage cannot be read. */
  deletePending(): Promise<boolean>;
}

/** How long a save or a delete waits for the other tabs before it gives up (having changed nothing). */
export const LOCK_WAIT_MS = 5000;

const REPORTS = "reports";
/** The SDK's own table for small notes about the queue; it never touches a name it did not write. */
const NOTES = "migrations";
const MARK = "travel-packing-delete-asked";

const unavailable = () =>
  Object.assign(new Error("The outbox is not available"), { code: "storage-unavailable" });

/** Whether this browser can keep tabs out of each other's way. Without that there is no outbox. */
export const canGuard = () => typeof navigator !== "undefined" && Boolean(navigator.locks);

/** Runs `work` holding the account's lock. Waiting ends with `signal` or after `waitMs`; work that has begun is never cut short. */
async function holding<T>(
  outboxKey: string,
  mode: LockMode,
  work: () => Promise<T>,
  { signal, waitMs }: { signal?: AbortSignal; waitMs?: number } = {},
): Promise<T> {
  // Nothing is ever saved or sent without locks, so there is nothing to keep a delete apart from.
  if (!canGuard()) return work();
  const waiting = new AbortController();
  let late = false;
  const give = () => waiting.abort();
  if (signal?.aborted) give();
  signal?.addEventListener("abort", give);
  const timer =
    waitMs === undefined
      ? undefined
      : setTimeout(() => {
          late = true;
          give();
        }, waitMs);
  const settled = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", give);
  };
  try {
    return await navigator.locks.request(
      `feedback-${accountScope(outboxKey)}`,
      { mode, signal: waiting.signal },
      () => {
        settled();
        return work();
      },
    );
  } catch (error) {
    throw late ? unavailable() : error;
  } finally {
    settled();
  }
}

async function inQueue<T>(
  queue: OfflineQueue,
  mode: IDBTransactionMode,
  body: (reports: IDBObjectStore, notes: IDBObjectStore, done: (value: T) => void) => void,
): Promise<T> {
  const { transact } = await import("@masra91/framebriar/browser/storage");
  const db = await queue.db();
  try {
    return await transact<T>(db, [REPORTS, NOTES], mode, (tx, done) =>
      body(tx.objectStore(REPORTS), tx.objectStore(NOTES), done),
    );
  } finally {
    db.close();
  }
}

const isMarked = (queue: OfflineQueue) =>
  inQueue<boolean>(queue, "readonly", (_reports, notes, done) => {
    const mark = notes.get(MARK);
    mark.onsuccess = () => done(mark.result !== undefined);
  });

const askDelete = (queue: OfflineQueue) =>
  inQueue<void>(queue, "readwrite", (_reports, notes) => void notes.put(1, MARK));

/** Removes the reports and the mark together. Without a mark it touches nothing. Resolves whether there was one. */
const deleteMarked = (queue: OfflineQueue) =>
  inQueue<boolean>(queue, "readwrite", (reports, notes, done) => {
    const mark = notes.get(MARK);
    mark.onsuccess = () => {
      done(mark.result !== undefined);
      if (mark.result === undefined) return;
      reports.clear().onsuccess = () => void notes.delete(MARK);
    };
  });

/** What is there now, read in one go. */
const lookInside = (queue: OfflineQueue) =>
  inQueue<{ marked: boolean; ids: string[] }>(queue, "readonly", (reports, notes, done) => {
    const mark = notes.get(MARK);
    mark.onsuccess = () => {
      const rows = reports.getAll();
      rows.onsuccess = () =>
        done({
          marked: mark.result !== undefined,
          ids: (rows.result as { report: { id: string } }[]).map((row) => row.report.id),
        });
    };
  });

/**
 * The delete itself. It has the outbox to itself from the first read to the last write. `known`: the mark is known to have been stored,
 * so if it is gone the delete was finished. Otherwise a missing mark proves nothing while there are reports.
 */
async function finish(
  queue: OfflineQueue,
  outboxKey: string,
  known: boolean,
  whenEmpty: () => Promise<unknown> = async () => undefined,
): Promise<DeleteOutcome> {
  try {
    return await holding(
      outboxKey,
      "exclusive",
      async (): Promise<DeleteOutcome> => {
        let removed = false;
        try {
          removed = await deleteMarked(queue);
        } catch {
          // It may still have happened. The mark says: it went with the reports, or they are both still here.
          const now = await lookInside(queue);
          if (now.marked) return now.ids.length > 0 ? "kept" : "unknown";
        }
        // Somebody else may have finished it before, and newer reports been saved since: those are left alone.
        const left = await lookInside(queue).catch(() => null);
        if (left?.ids.length === 0) await whenEmpty().catch(() => undefined);
        else if (!removed && !known) return left ? "failed" : "unknown";
        return "deleted";
      },
      { waitMs: LOCK_WAIT_MS },
    );
  } catch {
    return "unknown";
  }
}

async function askAndFinish(
  queue: OfflineQueue,
  outboxKey: string,
  stored: () => void = () => undefined,
  whenEmpty?: () => Promise<unknown>,
): Promise<DeleteOutcome> {
  try {
    await askDelete(queue);
  } catch {
    if (!(await isMarked(queue).catch(() => false))) return "failed";
  }
  stored();
  return finish(queue, outboxKey, true, whenEmpty);
}

/** Wraps the app's transport for the SDK: one report at a time, under the lock, and only one that is still to be sent. */
export function guardedSend(queue: OfflineQueue, outboxKey: string, send: SendReport): SendReport {
  return (input) =>
    holding(
      outboxKey,
      "shared",
      async () => {
        const { marked, ids } = await lookInside(queue);
        if (input.signal?.aborted || marked || !ids.includes(input.report.id)) throw unavailable();
        return send(input);
      },
      { signal: input.signal },
    );
}

export function guardedOutbox(
  box: DurableFeedback,
  queue: OfflineQueue,
  outboxKey: string,
): Outbox {
  /** The SDK's own clear, only ever on an outbox that is empty already: it is what makes it publish the new count. */
  const publish = (): Promise<OutboxStatus> => box.clear();
  /** This tab knows that the delete now open was stored. */
  let known = false;
  const pending = async () => {
    const marked = await isMarked(queue);
    known ||= marked;
    return marked;
  };
  const settle = (outcome: DeleteOutcome) => {
    if (outcome === "deleted") known = false;
    return outcome;
  };
  return {
    status: box.status,
    subscribe: box.subscribe,
    // Sending starts only with no delete open, so what this tab knew of an earlier one says nothing about the next.
    start: () => {
      known = false;
      return box.start();
    },
    resume: box.resume,
    stop: box.stop,
    deletePending: pending,
    clear: async (stored) => {
      box.stop();
      known = false;
      const asked = () => {
        known = true;
        stored?.();
      };
      return settle(await askAndFinish(queue, outboxKey, asked, publish));
    },
    finishDelete: async (stored) => {
      box.stop();
      if (await pending().catch(() => false)) stored?.();
      return settle(await finish(queue, outboxKey, known, publish));
    },
    enqueue: (options) =>
      holding(
        outboxKey,
        "shared",
        async () => {
          if (await isMarked(queue)) throw unavailable();
          const saved = await box.enqueue(options);
          // A delete asked for during the save takes this report with it as soon as the lock is free, so it was not saved.
          if (await isMarked(queue).catch(() => false)) throw unavailable();
          return saved;
        },
        { signal: options.signal, waitMs: LOCK_WAIT_MS },
      ),
  };
}

/** Opens an account's queue without the rest of the outbox. */
export async function openQueue(outboxKey: string, indexedDB?: IDBFactory): Promise<OfflineQueue> {
  const { OfflineQueue } = await import("@masra91/framebriar/browser/queue");
  return new OfflineQueue(accountScope(outboxKey), indexedDB ? { indexedDB } : {});
}

/** The same delete for an account whose outbox is not (or not yet) open in this tab. Never rejects. */
export async function clearClosedOutbox(
  factory: IDBFactory,
  outboxKey: string,
): Promise<DeleteOutcome> {
  try {
    return await askAndFinish(await openQueue(outboxKey, factory), outboxKey);
  } catch {
    return "unknown";
  }
}

/**
 * After the account's reports were to be deleted with this `outcome`: removes the database itself, unless it holds reports nobody asked
 * to delete (saved after that delete had finished). Resolves whether it is gone. Never rejects.
 */
export async function dropOutboxDatabase(
  factory: IDBFactory,
  outboxKey: string,
  outcome: DeleteOutcome,
): Promise<boolean> {
  const look = async () => lookInside(await openQueue(outboxKey, factory));
  // With no mark to say which reports were meant, they are the ones that are there now, before any wait for the lock.
  const meant =
    outcome === "failed"
      ? await look().then(
          (now) => now.ids,
          () => [],
        )
      : [];
  try {
    return await holding(
      outboxKey,
      "exclusive",
      async () => {
        try {
          const now = await look();
          if (!now.marked && now.ids.some((id) => !meant.includes(id))) return false;
        } catch {
          // Unreadable, so nothing can have been saved in it since.
        }
        return deleteAccountOutbox(factory, outboxKey);
      },
      { waitMs: LOCK_WAIT_MS },
    );
  } catch {
    return false;
  }
}

/** Every account with a database in this browser. Empty when the browser cannot list them. */
export async function accountsWithOutbox(factory: IDBFactory): Promise<string[]> {
  if (typeof factory.databases !== "function") return [];
  const names = (await factory.databases().catch(() => [])).map((entry) => entry.name ?? "");
  return names
    .filter((name) => name.startsWith(ACCOUNT_DB_PREFIX))
    .map((name) => name.slice(ACCOUNT_DB_PREFIX.length));
}
