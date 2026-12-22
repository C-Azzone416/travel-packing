// @vitest-environment jsdom
// "Delete unsent reports" through the real provider, the app's real loadOutbox and the real vendored SDK (vendor/framebriar) on
// an in-memory IndexedDB. The SDK's clear() also stops delivery: the provider must restart it for the outbox still in use, and
// for no other.
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeFeedbackServer, OUTBOX_KEY_B } from "@/test/fake-feedback-server";
import { createMemoryIdb } from "@/test/memory-idb";
import { clearLocalFeedbackAfterAccountClosure } from "./account-closure-cleanup";
import {
  FeedbackAccessProvider,
  loadOutbox,
  useFeedbackAccess,
  type CreateOutbox,
} from "./FeedbackAccess";

vi.mock("next/navigation", () => ({ usePathname: () => "/trips" }));

let idb: ReturnType<typeof createMemoryIdb>;
beforeEach(() => {
  idb = createMemoryIdb();
  vi.stubGlobal("indexedDB", idb.factory);
});
afterEach(() => vi.unstubAllGlobals());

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

async function mount() {
  const server = createFakeFeedbackServer({ status: "connected" });
  const outboxes = observedOutboxes();
  let api!: ReturnType<typeof useFeedbackAccess>;
  function Probe() {
    api = useFeedbackAccess();
    return null;
  }
  const view = render(
    <FeedbackAccessProvider
      enabled
      fetchImpl={server.fetch}
      indexedDBImpl={idb.factory}
      createChannel={() => null}
      createOutbox={outboxes.create}
    >
      <Probe />
    </FeedbackAccessProvider>,
  );
  await waitFor(() => expect(api.status?.canCapture).toBe(true));
  await waitFor(() => expect(api.outbox.state).toBe("available"));
  const save = async () => {
    const prepared = await api.prepareReport({
      notes: "kept",
      screenshot: null,
      context: {
        gameId: "travel-packing",
        buildSha: null,
        scene: "trip",
        platform: "test",
        input: "touch",
        capturedAt: "2026-10-21T12:00:00.000Z",
      } as never,
    });
    await act(async () => expect((await api.saveReport(prepared)).ok).toBe(true));
    return prepared.report.id;
  };
  return { server, outboxes, view, save, api: () => api };
}

/** Starts "delete unsent" and returns once the SDK's clear() is under way but held open. */
async function startHeldClear(app: Awaited<ReturnType<typeof mount>>) {
  const release = app.outboxes.hold();
  let clearing!: Promise<void>;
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

    await act(() => app.api().clearUnsent());
    const next = await app.save();

    await waitFor(() => expect(app.server.delivered).toEqual([next]));
    expect(app.server.delivered).not.toContain(deleted);
  });

  it("restarts delivery when the delete itself reports a failure", async () => {
    const app = await mount();
    app.outboxes.control.fail = true;
    await act(() => app.api().clearUnsent());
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
