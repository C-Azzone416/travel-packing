// @vitest-environment node
// The app's REAL outbox builder (loadOutbox) over the REAL vendored SDK (OfflineQueue + durable outbox, vendor/framebriar), on an
// in-memory browser IndexedDB (src/test/memory-idb.ts). Proves what the move from the 0.4 package to the current source must keep:
// reports already on the device are retained, bound only to their own account's database and never rebound, pruned or sent without
// a receipt; nothing uses a browser credential or the network; the app adds no diagnostics.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableFeedback } from "@masra91/framebriar/browser/durable-feedback";
import { OfflineQueue } from "@masra91/framebriar/browser/queue";
import { normalizeReport } from "@masra91/framebriar/protocol";
import { accountDatabaseName, accountEnrollment, accountScope } from "./account-scope";
import { loadOutbox } from "./FeedbackAccess";
import { createMemoryIdb } from "@/test/memory-idb";

const KEY_A = "A".repeat(43);
const KEY_B = "B".repeat(43);
const DB_A = accountDatabaseName(KEY_A);
const DB_B = accountDatabaseName(KEY_B);
const OLD_ROW = { attempts: 2, nextAttemptAt: 0, queuedAt: 1 };

const report = () =>
  normalizeReport({
    v: 1,
    id: randomUUID(),
    gameId: "travel-packing",
    buildSha: null,
    scene: "trip",
    sessionId: "session-1",
    seed: null,
    platform: "test",
    input: "touch",
    capturedAt: "2026-10-21T12:00:00.000Z",
    notes: "kept",
    breadcrumbs: [],
    media: null,
  });
const oldRow = (r = report()) => ({ report: r, blob: null, ...OLD_ROW });

type Send = Parameters<typeof loadOutbox>[0]["send"];
const failing = () =>
  vi.fn(async () => Promise.reject(Object.assign(new Error("down"), { code: "network" })));
const delivering = () =>
  vi.fn(async ({ report: sent }: { report: { id: string } }) => ({
    id: sent.id,
    status: "ready",
    gameId: "travel-packing",
  }));

let idb: ReturnType<typeof createMemoryIdb>;
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  idb = createMemoryIdb();
  fetchSpy = vi.fn(() => Promise.reject(new Error("the test reached the real network")));
  vi.stubGlobal("indexedDB", idb.factory);
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

async function open(key: string, send: unknown, onReceipt = vi.fn()) {
  const box = await loadOutbox({ outboxKey: key, send: send as Send, onReceipt });
  if (!box) throw new Error("no outbox");
  return box;
}

describe("reports queued by the previous SDK (version 1 database, no enrollment reference)", () => {
  it("are all kept, bound to their own account's database, and upgraded in place", async () => {
    const rows = [oldRow(), oldRow()];
    idb.seedVersion1(DB_A, rows);
    const send = failing();
    const box = await open(KEY_A, send);
    await box.start();
    const kept = idb.rows(DB_A);
    expect(kept).toHaveLength(2);
    for (const row of kept) {
      expect(row).toMatchObject({ enrollmentRef: accountScope(KEY_A), code: "network" });
      expect(row).not.toHaveProperty("held");
    }
    expect((kept as { report: { id: string } }[]).map((r) => r.report.id).sort()).toEqual(
      rows.map((r) => r.report.id).sort(),
    );
    expect(idb.version(DB_A)).toBe(2);
    expect(box.status()).toMatchObject({ items: 2, heldForEnrollment: 0 });
    // Failing for as long as it likes, nothing is ever pruned or cleared.
    await box.resume();
    expect(idb.rows(DB_A)).toHaveLength(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    box.stop();
  });

  it("cannot move to another account: that account opens its own database and never sees or sends them", async () => {
    idb.seedVersion1(DB_A, [oldRow()]);
    const sendB = delivering();
    const boxB = await open(KEY_B, sendB);
    await boxB.start();
    await boxB.resume();
    expect(sendB).not.toHaveBeenCalled();
    expect(boxB.status()).toMatchObject({ items: 0 });
    expect(idb.rows(DB_A)).toHaveLength(1);
    expect(idb.rows(DB_A)[0]).not.toHaveProperty("enrollmentRef");
    expect(idb.version(DB_A)).toBe(1);
    expect(idb.names().sort()).toEqual([DB_A, DB_B].sort());
    boxB.stop();
  });

  it("are removed only by a matching receipt", async () => {
    const row = oldRow();
    idb.seedVersion1(DB_A, [row]);
    const onReceipt = vi.fn();
    const send = delivering();
    const box = await open(KEY_A, send, onReceipt);
    await box.start();
    expect(send).toHaveBeenCalledTimes(1);
    expect(onReceipt).toHaveBeenCalledWith({
      id: row.report.id,
      gameId: "travel-packing",
      status: "ready",
    });
    expect(idb.rows(DB_A)).toHaveLength(0);
    box.stop();
  });
});

describe("a report bound to another enrollment (a host whose enrollment reference differs from the one the report was saved under)", () => {
  it("is held: never sent, never rebound and never removed", async () => {
    const queueOf = () => new OfflineQueue(accountScope(KEY_A));
    const outboxFor = (key: string, send: unknown) =>
      createDurableFeedback({
        gameId: "travel-packing",
        endpoint: "https://feedback.invalid/api",
        enrollment: accountEnrollment(key),
        queue: queueOf(),
        send: send as never,
      });
    // Saved by the real outbox under account A's enrollment.
    const first = outboxFor(KEY_A, failing());
    const saved = await first.enqueue({
      report: report(),
      media: null,
      enrollmentRef: accountScope(KEY_A),
    });
    expect(idb.rows(DB_A)[0]).toMatchObject({ enrollmentRef: accountScope(KEY_A) });
    first.stop();
    // The same database now opened under a different enrollment: nothing is sent, rebound or removed, and a held report is counted.
    const send = delivering();
    const other = outboxFor(KEY_B, send);
    await other.start();
    await other.resume();
    expect(send).not.toHaveBeenCalled();
    expect(idb.rows(DB_A)).toHaveLength(1);
    expect(idb.rows(DB_A)[0]).toMatchObject({
      enrollmentRef: accountScope(KEY_A),
      held: true,
      code: "permanent",
    });
    expect((idb.rows(DB_A)[0].report as { id: string }).id).toBe(saved.id);
    expect(other.status()).toMatchObject({ items: 1, heldForEnrollment: 1 });
    other.stop();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("saving and sending", () => {
  it("goes only through the app's transport, with no token and no network of its own", async () => {
    let token: unknown = "unset";
    const send = vi.fn(
      async (options: { report: { id: string }; getToken: () => Promise<unknown> }) => {
        token = await options.getToken();
        return { id: options.report.id, status: "ready", gameId: "travel-packing" };
      },
    );
    const box = await open(KEY_A, send);
    await box.start();
    const saved = await box.enqueue({
      report: report(),
      media: null,
      includeDiagnostics: false,
      enrollmentRef: accountScope(KEY_A),
    });
    expect(saved).toMatchObject({ status: "saved-local", sent: false });
    await box.resume();
    expect(send).toHaveBeenCalledTimes(1);
    expect(token).toBeUndefined();
    expect(send.mock.calls[0][0].report).not.toHaveProperty("diagnostics");
    expect(fetchSpy).not.toHaveBeenCalled();
    box.stop();
  });

  it("refuses to save under another enrollment or none, and saves nothing", async () => {
    const box = await open(KEY_A, failing());
    await box.start();
    await expect(
      box.enqueue({ report: report(), media: null, enrollmentRef: accountScope(KEY_B) }),
    ).rejects.toMatchObject({ code: "enrollment-changed", stage: "pre-commit" });
    await expect(box.enqueue({ report: report(), media: null } as never)).rejects.toMatchObject({
      code: "enrollment-changed",
    });
    expect(idb.rows(DB_A)).toHaveLength(0);
    box.stop();
  });
});
