// @vitest-environment jsdom
// "Delete unsent reports" through the real provider, the app's real loadOutbox and the real vendored SDK (vendor/framebriar) on
// an in-memory IndexedDB. The SDK's clear() also stops delivery: the provider must restart it for the outbox still in use, and
// for no other.
import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeFeedbackServer,
  OUTBOX_KEY_A,
  OUTBOX_KEY_B,
  type FakeFeedbackServer,
} from "@/test/fake-feedback-server";
import { makeDue, openTab, pageEvent, queuedIds, settle } from "@/test/feedback-app";
import { createMemoryIdb } from "@/test/memory-idb";
import { clearLocalFeedbackAfterAccountClosure } from "./account-closure-cleanup";
import { loadOutbox, type CreateOutbox } from "./FeedbackAccess";
import { deleteMarkName, deletePending, markDelete, unmarkDelete } from "./unsent-delete";

vi.mock("next/navigation", () => ({ usePathname: () => "/trips" }));

let idb: ReturnType<typeof createMemoryIdb>;
beforeEach(() => {
  idb = createMemoryIdb();
  vi.stubGlobal("indexedDB", idb.factory);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of [OUTBOX_KEY_A, OUTBOX_KEY_B]) unmarkDelete(key);
});

/** The real outbox, with its starts counted and its clear() held open (or made to fail) on demand. */
function observedOutboxes() {
  const boxes: { starts: number; clears: number }[] = [];
  const control = { gate: Promise.resolve(), fail: false };
  const create: CreateOutbox = async (options) => {
    const real = (await loadOutbox(options))!;
    const seen = { starts: 0, clears: 0 };
    boxes.push(seen);
    return {
      ...real,
      start: () => {
        seen.starts++;
        return real.start();
      },
      clear: async () => {
        seen.clears++;
        const result = await real.clear();
        await control.gate;
        if (control.fail) throw new Error("storage failed");
        return result;
      },
    };
  };
  const hold = () => {
    let release!: () => void;
    control.gate = new Promise<void>((done) => (release = done));
    return () => release();
  };
  return { boxes, control, create, hold };
}

async function mount(server: FakeFeedbackServer = createFakeFeedbackServer({ status: "connected" })) {
  const outboxes = observedOutboxes();
  const tab = await openTab({ server, idb, createOutbox: outboxes.create });
  return { ...tab, outboxes };
}

/** One report that could not be sent the first time and could be sent now. */
async function withADueReport() {
  const app = await mount();
  app.server.failNext("reports", { kind: "network" });
  const id = await app.save();
  await waitFor(() => expect(app.api().outbox.waiting).toBe(1));
  await waitFor(() => expect(app.server.count("reports")).toBe(1));
  await settle();
  makeDue(idb, OUTBOX_KEY_A);
  return { app, id };
}

/** Everything that normally makes a waiting report go out. */
async function nudge(app: Awaited<ReturnType<typeof mount>>) {
  makeDue(idb, OUTBOX_KEY_A);
  await pageEvent("online");
  await pageEvent("pagehide");
  await pageEvent("pageshow");
  await settle();
  await act(async () => void (await app.api().flushNow()));
  await settle();
}

/** Starts "delete unsent" and returns once the SDK's clear() is under way but held open. */
async function startHeldClear(app: Awaited<ReturnType<typeof mount>>) {
  const release = app.outboxes.hold();
  let clearing!: Promise<unknown>;
  act(() => void (clearing = app.api().clearUnsent()));
  await waitFor(() => expect(app.outboxes.boxes[0].clears).toBe(1));
  const starts = app.outboxes.boxes[0].starts;
  return {
    starts,
    finish: () =>
      act(async () => {
        release();
        await clearing;
      }),
  };
}

describe("delete unsent reports", () => {
  it("never sends what it deleted, and delivers the next report without a reload", async () => {
    const app = await mount();
    app.server.failNext("reports", { kind: "network" });
    const deleted = await app.save();
    await waitFor(() => expect(app.server.count("reports")).toBe(1));
    await waitFor(() => expect(app.api().outbox.waiting).toBe(1));

    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    expect(app.api().deleteFailure).toBeNull();
    const next = await app.save();

    await waitFor(() => expect(app.server.delivered).toEqual([next]));
    expect(app.server.delivered).not.toContain(deleted);
  });

  it("a failure reported after the delete was committed is still a delete: the outbox is read again and is empty", async () => {
    const app = await mount();
    app.outboxes.control.fail = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it.each([
    ["sign-out", (app: Awaited<ReturnType<typeof mount>>) => app.api().clearLocal()],
    [
      "account closure",
      () =>
        clearLocalFeedbackAfterAccountClosure({
          enabled: () => true,
          indexedDB: () => idb.factory,
        }),
    ],
  ])("stays stopped when %s happens while it is deleting", async (_name, end) => {
    const app = await mount();
    const held = await startHeldClear(app);
    let ending!: Promise<unknown>;
    act(() => void (ending = Promise.resolve(end(app))));
    await held.finish();
    await act(async () => void (await ending));
    expect(app.outboxes.boxes[0].starts).toBe(held.starts);
  });

  it("does not restart the old account's outbox after an account switch", async () => {
    const app = await mount();
    const held = await startHeldClear(app);
    app.server.state.outboxKey = OUTBOX_KEY_B;
    await act(() => app.api().refresh());
    await waitFor(() => expect(app.outboxes.boxes).toHaveLength(2));
    await held.finish();
    expect(app.outboxes.boxes[0].starts).toBe(held.starts);
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("stays stopped after unmount", async () => {
    const app = await mount();
    const held = await startHeldClear(app);
    app.view.unmount();
    await held.finish();
    expect(app.outboxes.boxes[0].starts).toBe(held.starts);
  });

  it("stays stopped while the page is hidden away, and resumes when it is shown", async () => {
    const app = await mount();
    const held = await startHeldClear(app);
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await held.finish();
    expect(app.outboxes.boxes[0].starts).toBe(held.starts);
    act(() => void window.dispatchEvent(new Event("pageshow")));
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });
});

describe("a delete that fails before anything is committed", () => {
  it("says the reports are still here and sends none of them until a repeat really deletes them", async () => {
    const { app, id } = await withADueReport();
    idb.refuse.clear = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));

    expect(outcome).toBe("kept");
    expect(app.api().deleteFailure).toBe("kept");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
    await nudge(app);
    expect(app.server.count("reports")).toBe(1);
    expect(app.server.delivered).toEqual([]);
    expect(await act(() => app.api().flushNow())).toEqual({ remaining: 1, attempted: false });

    idb.refuse.clear = false;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    expect(app.api().deleteFailure).toBeNull();
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("does not guess when it cannot look: the outcome is unknown and nothing is sent", async () => {
    const { app, id } = await withADueReport();
    idb.refuse.clear = idb.refuse.read = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("unknown");
    expect(app.api().deleteFailure).toBe("unknown");
    idb.refuse.read = false;
    await nudge(app);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
    expect(app.server.count("reports")).toBe(1);
  });

  it("holds after a reload, which tries the delete again before anything is sent", async () => {
    const { app } = await withADueReport();
    idb.refuse.clear = true;
    await act(async () => void (await app.api().clearUnsent()));
    app.view.unmount();

    const again = await mount(app.server);
    await waitFor(() => expect(again.api().deleteFailure).toBe("kept"));
    await nudge(again);
    expect(app.server.count("reports")).toBe(1);
    again.view.unmount();

    idb.refuse.clear = false;
    makeDue(idb, OUTBOX_KEY_A);
    const last = await mount(app.server);
    await waitFor(() => expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]));
    const next = await last.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
    expect(last.api().deleteFailure).toBeNull();
  });

  it("saves no new report among the ones still to be deleted", async () => {
    const { app, id } = await withADueReport();
    idb.refuse.clear = true;
    await act(async () => void (await app.api().clearUnsent()));
    expect((await app.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);

    idb.refuse.clear = false;
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("stops the other tabs of this account too, until the delete is done", async () => {
    const { app, id } = await withADueReport();
    const changed = () =>
      act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", { key: deleteMarkName(OUTBOX_KEY_A), newValue: null }),
        );
      });
    // What this tab sees when another one starts a delete.
    markDelete(OUTBOX_KEY_A);
    await changed();
    makeDue(idb, OUTBOX_KEY_A);
    await pageEvent("pageshow");
    await settle();
    expect(app.api().deleteFailure).toBe("unknown");
    expect(app.server.count("reports")).toBe(1);

    unmarkDelete(OUTBOX_KEY_A);
    await changed();
    expect(app.api().deleteFailure).toBeNull();
    await waitFor(() => expect(app.server.delivered).toEqual([id]));
  });

  it("holds in this page even when the browser will not store the mark", async () => {
    const { app } = await withADueReport();
    idb.refuse.clear = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await act(async () => void (await app.api().clearUnsent()));
    expect(app.api().deleteFailure).toBe("kept");
    await nudge(app);
    expect(app.server.count("reports")).toBe(1);
  });

  it("at sign-out: the reports are deleted, not sent, the next time this account signs in here", async () => {
    const { app } = await withADueReport();
    idb.refuse.clear = idb.refuse.deleteDatabase = true;
    await act(() => app.api().clearLocal());
    expect(deletePending(OUTBOX_KEY_A)).toBe(true);
    app.view.unmount();

    idb.refuse.clear = idb.refuse.deleteDatabase = false;
    makeDue(idb, OUTBOX_KEY_A);
    await mount(app.server);
    await waitFor(() => expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]));
    await settle();
    expect(app.server.count("reports")).toBe(1);
    expect(deletePending(OUTBOX_KEY_A)).toBe(false);
  });
});
