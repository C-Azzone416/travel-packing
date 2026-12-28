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
import { deleteAsked, makeDue, openTab, pageEvent, queuedIds, settle } from "@/test/feedback-app";
import { createMemoryIdb } from "@/test/memory-idb";
import { clearLocalFeedbackAfterAccountClosure } from "./account-closure-cleanup";
import { loadOutbox, type AccountChannel, type CreateOutbox } from "./FeedbackAccess";
import { clearClosedOutbox } from "./outbox";

vi.mock("next/navigation", () => ({ usePathname: () => "/trips" }));

let idb: ReturnType<typeof createMemoryIdb>;
beforeEach(() => {
  idb = createMemoryIdb();
  vi.stubGlobal("indexedDB", idb.factory);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The real outbox, with its starts counted and its clear() held open on demand. */
function observedOutboxes() {
  const boxes: { starts: number; clears: number }[] = [];
  const control = { gate: Promise.resolve() };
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
      clear: async (stored) => {
        seen.clears++;
        const result = await real.clear(stored);
        await control.gate;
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

async function mount(
  server: FakeFeedbackServer = createFakeFeedbackServer({ status: "connected" }),
  channel?: AccountChannel,
) {
  const outboxes = observedOutboxes();
  const tab = await openTab({ server, idb, channel, createOutbox: outboxes.create });
  return { ...tab, outboxes };
}

/** One report that could not be sent the first time and could be sent now. */
async function withADueReport(channel?: AccountChannel) {
  const app = await mount(undefined, channel);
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

  it("a failure reported after the delete was committed is still a delete: the outbox is read again and says so", async () => {
    const { app } = await withADueReport();
    idb.refuse.answer = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    idb.refuse.answer = false;
    expect(outcome).toBe("deleted");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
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

  it("holds in every other tab and after a reload, though nobody told them", async () => {
    const app = await mount();
    const other = await mount(app.server);
    app.server.failNext("reports", { kind: "network" });
    const id = await app.save();
    await waitFor(() => expect(app.server.count("reports")).toBe(1));
    await settle();
    idb.refuse.clear = true;
    await act(async () => void (await app.api().clearUnsent()));
    app.view.unmount();

    await nudge(other);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
    expect(app.server.count("reports")).toBe(1);
    // Nor does the other tab add to them.
    expect((await other.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });

    idb.refuse.clear = false;
    const next = await other.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("promises nothing when the browser stores not even the wish, holds in this page, and asks again on a repeat", async () => {
    const { app, id } = await withADueReport();
    idb.refuse.write = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("failed");
    expect(app.api().deleteFailure).toBe("failed");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
    idb.refuse.write = false;
    await nudge(app);
    expect(app.server.count("reports")).toBe(1);

    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
  });

  it("a wish that was never stored is not done because a new report is saved: nothing is sent until a repeat deletes them", async () => {
    const { app, id } = await withADueReport();
    idb.refuse.write = true;
    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    idb.refuse.write = false;
    expect(outcome).toBe("failed");

    expect((await app.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });
    await nudge(app);
    expect(app.server.count("reports")).toBe(1);
    expect(app.api().deleteFailure).toBe("failed");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);

    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("a delete another tab announced but never stored is not confirmed here while the reports remain", async () => {
    const channel: AccountChannel = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
    const { app, id } = await withADueReport(channel);
    act(() => void channel.onmessage!({ data: `deleting ${OUTBOX_KEY_A}` } as MessageEvent));
    expect(app.api().deleteFailure).toBe("unknown");
    expect(deleteAsked(idb, OUTBOX_KEY_A)).toBe(false);

    let outcome: unknown;
    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("failed");
    await nudge(app);
    expect(app.server.count("reports")).toBe(1);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
    expect(channel.postMessage).not.toHaveBeenCalledWith(`deleted ${OUTBOX_KEY_A}`);

    await act(async () => void (outcome = await app.api().clearUnsent()));
    expect(outcome).toBe("deleted");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
  });

  it("having seen one delete finished proves nothing about a later one that could not be stored", async () => {
    const channel: AccountChannel = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
    const hear = (what: string) =>
      act(async () => void channel.onmessage!({ data: `${what} ${OUTBOX_KEY_A}` } as MessageEvent));
    const { app } = await withADueReport(channel);
    idb.refuse.clear = true;
    await act(async () => void (await app.api().clearUnsent()));
    expect(app.api().deleteFailure).toBe("kept");
    // Another tab finishes it, and a report is saved since.
    idb.refuse.clear = false;
    expect(await clearClosedOutbox(idb.factory, OUTBOX_KEY_A)).toBe("deleted");
    await hear("deleted");
    app.server.failNext("reports", { kind: "network" });
    const id = await app.save();
    await waitFor(() => expect(app.server.count("reports")).toBe(2));
    await settle();
    // That tab is asked to delete again and cannot store it.
    await hear("failed");
    expect((await app.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });
    await nudge(app);
    expect(app.server.count("reports")).toBe(2);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
  });

  it("tells the other tabs of a delete only once the wish is stored", async () => {
    const said: string[] = [];
    const channel: AccountChannel = {
      close: vi.fn(),
      onmessage: null,
      postMessage: (message) =>
        void said.push(`${message.split(" ")[0]}, stored: ${deleteAsked(idb, OUTBOX_KEY_A)}`),
    };
    const { app } = await withADueReport(channel);
    idb.refuse.write = true;
    await act(async () => void (await app.api().clearUnsent()));
    idb.refuse.write = false;
    expect(said).toEqual(["failed, stored: false"]);
    await act(async () => void (await app.api().clearUnsent()));
    expect(said.slice(1)).toEqual(["deleting, stored: true", "deleted, stored: false"]);
  });

  it("at sign-out: the reports are deleted, not sent, the next time this account signs in here", async () => {
    const { app } = await withADueReport();
    idb.refuse.clear = idb.refuse.deleteDatabase = true;
    await act(() => app.api().clearLocal());
    expect(deleteAsked(idb, OUTBOX_KEY_A)).toBe(true);
    app.view.unmount();

    idb.refuse.clear = idb.refuse.deleteDatabase = false;
    makeDue(idb, OUTBOX_KEY_A);
    await mount(app.server);
    await waitFor(() => expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]));
    await settle();
    expect(app.server.count("reports")).toBe(1);
    expect(deleteAsked(idb, OUTBOX_KEY_A)).toBe(false);
  });
});

describe("signing out before the outbox is open", () => {
  /** A page whose outbox has not opened yet, over a report left from an earlier visit. */
  async function openingPage(statusFetch?: typeof fetch) {
    const { app, id } = await withADueReport();
    app.view.unmount();
    let open!: () => void;
    const gate = new Promise<void>((done) => (open = done));
    const page = openTab({
      server: app.server,
      idb,
      fetchImpl: statusFetch,
      ready: false,
      createOutbox: async (options) => {
        await gate;
        return loadOutbox(options);
      },
    });
    return { app, id, page: await page, open };
  }

  it("deletes the reports left from an earlier visit, and opens no outbox afterwards", async () => {
    const { app, page, open } = await openingPage();
    await waitFor(() => expect(page.api().scopeKey).toBe(OUTBOX_KEY_A));
    await act(() => page.api().clearLocal());
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
    open();
    await pageEvent("pageshow");
    await settle();
    expect((await page.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });
    expect(app.server.count("reports")).toBe(1);
  });

  it("does so even if the page never heard who is signed in", async () => {
    const silent = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const { page } = await openingPage(silent);
    expect(page.api().scopeKey).toBeNull();
    await act(() => page.api().clearLocal());
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
  });
});

describe("a sign-out that fails", () => {
  const signOutLocally = async (app: Awaited<ReturnType<typeof mount>>) => {
    let resume!: void | (() => void);
    await act(async () => void (resume = await app.api().clearLocal()));
    return resume as () => void;
  };

  it("lets feedback be saved and sent again without a reload", async () => {
    const app = await mount();
    const resume = await signOutLocally(app);
    expect((await app.trySave()).outcome).toEqual({ ok: false, reason: "unavailable" });

    await act(async () => resume());
    await waitFor(() => expect(app.outboxes.boxes).toHaveLength(2));
    await settle();
    const next = await app.save();
    await waitFor(() => expect(app.server.delivered).toEqual([next]));
  });

  it("opens nothing when the server says the session did end", async () => {
    const app = await mount();
    const resume = await signOutLocally(app);
    app.server.state.session = "out";
    await act(async () => resume());
    await settle();
    expect(app.outboxes.boxes).toHaveLength(1);
    expect((await app.trySave()).outcome.ok).toBe(false);
  });

  const stays = async (app: Awaited<ReturnType<typeof mount>>) => {
    await settle();
    expect(app.outboxes.boxes).toHaveLength(1);
    expect((await app.trySave()).outcome.ok).toBe(false);
  };

  it.each([
    ["cannot be reached", { kind: "network" } as const],
    ["answers 503", { kind: "status", status: 503 } as const],
  ])("stays closed when the server %s", async (_name, failure) => {
    const app = await mount();
    const resume = await signOutLocally(app);
    app.server.failNext("status", failure);
    await act(async () => resume());
    await stays(app);
  });

  it("is only for the account that was signing out", async () => {
    const app = await mount();
    const resume = await signOutLocally(app);
    app.server.state.outboxKey = OUTBOX_KEY_B;
    await act(async () => resume());
    await stays(app);
  });

  it.each(["before", "during"])("stays closed after an account closure %s it", async (when) => {
    const app = await mount();
    const resume = await signOutLocally(app);
    const close = () =>
      clearLocalFeedbackAfterAccountClosure({ enabled: () => true, indexedDB: () => idb.factory });
    if (when === "before") await act(close);
    await act(async () => {
      resume();
      if (when === "during") await close();
    });
    await stays(app);
  });

  it("a second try clears only the account that was signing out", async () => {
    const app = await mount();
    await signOutLocally(app);
    const other = await openTab({ server: app.server, idb, ready: false });
    app.server.state.outboxKey = OUTBOX_KEY_B;
    await act(() => other.api().refresh());
    await waitFor(() => expect(other.api().outbox.state).toBe("available"));
    app.server.failNext("reports", { kind: "network" });
    const id = await other.save();
    await settle();
    await signOutLocally(app);
    expect(queuedIds(idb, OUTBOX_KEY_B)).toEqual([id]);
  });

  it("an earlier sign-out's resume does not undo a later one", async () => {
    const app = await mount();
    const first = await signOutLocally(app);
    await signOutLocally(app);
    await act(async () => first());
    await settle();
    expect(app.outboxes.boxes).toHaveLength(1);
  });

  it("keeps holding reports whose delete could not be stored", async () => {
    const { app, id } = await withADueReport();
    Object.assign(idb.refuse, { write: true, clear: true, deleteDatabase: true });
    const resume = await signOutLocally(app);
    Object.assign(idb.refuse, { write: false, clear: false, deleteDatabase: false });
    await act(async () => resume());
    await waitFor(() => expect(app.outboxes.boxes).toHaveLength(2));
    await nudge(app);
    expect(app.server.delivered).toEqual([]);
    expect(app.api().deleteFailure).toBe("failed");
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
  });

  it("claims nothing is left when removing the database did delete them", async () => {
    const { app } = await withADueReport();
    Object.assign(idb.refuse, { write: true, clear: true });
    const resume = await signOutLocally(app);
    Object.assign(idb.refuse, { write: false, clear: false });
    await act(async () => resume());
    await waitFor(() => expect(app.outboxes.boxes).toHaveLength(2));
    await settle();
    expect(app.api().deleteFailure).toBeNull();
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([]);
    expect(app.server.delivered).toEqual([]);
  });
});
