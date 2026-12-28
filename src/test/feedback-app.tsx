// One open tab of the app's feedback: the real provider, the app's real loadOutbox and the real vendored SDK (vendor/framebriar), on an
// in-memory IndexedDB and a stand-in for the app's own routes. Several tabs of one browser share the `idb` (and, in jsdom, the window).
import { act, render, waitFor } from "@testing-library/react";
import { expect } from "vitest";
import { accountDatabaseName } from "@/features/feedback/account-scope";
import {
  FeedbackAccessProvider,
  loadOutbox,
  useFeedbackAccess,
  type AccountChannel,
  type CreateOutbox,
} from "@/features/feedback/FeedbackAccess";
import type { FakeFeedbackServer } from "./fake-feedback-server";
import type { createMemoryIdb } from "./memory-idb";

type MemoryIdb = ReturnType<typeof createMemoryIdb>;

export async function openTab(options: {
  server: FakeFeedbackServer;
  idb: MemoryIdb;
  createOutbox?: CreateOutbox;
  channel?: AccountChannel | null;
  fetchImpl?: typeof fetch;
  /** False returns the page as it starts, before it has heard who is signed in. */
  ready?: boolean;
}) {
  const { server, idb } = options;
  let api!: ReturnType<typeof useFeedbackAccess>;
  function Probe() {
    api = useFeedbackAccess();
    return null;
  }
  const view = render(
    <FeedbackAccessProvider
      enabled
      fetchImpl={options.fetchImpl ?? server.fetch}
      indexedDBImpl={idb.factory}
      createChannel={() => options.channel ?? null}
      createOutbox={options.createOutbox ?? loadOutbox}
    >
      <Probe />
    </FeedbackAccessProvider>,
  );
  if (options.ready !== false) {
    await waitFor(() => expect(api.status?.canCapture).toBe(true));
    await waitFor(() => expect(api.outbox.state).toBe("available"));
  }
  const trySave = async () => {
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
    let outcome!: Awaited<ReturnType<typeof api.saveReport>>;
    await act(async () => void (outcome = await api.saveReport(prepared)));
    return { id: prepared.report.id, outcome };
  };
  const save = async () => {
    const saved = await trySave();
    expect(saved.outcome.ok).toBe(true);
    return saved.id;
  };
  return { server, view, trySave, save, api: () => api };
}

export type OpenTab = Awaited<ReturnType<typeof openTab>>;

/** The ids of the reports this browser holds for an account. */
export const queuedIds = (idb: MemoryIdb, outboxKey: string) =>
  idb.rows(accountDatabaseName(outboxKey)).map((row) => (row.report as { id: string }).id);

/** Whether this browser still remembers that the account's unsent reports are to be deleted. */
export const deleteAsked = (idb: MemoryIdb, outboxKey: string) =>
  idb.notes(accountDatabaseName(outboxKey)).length > 0;

/** Ends every retry delay, so a report that is still not sent was held back and not merely waiting its turn. */
export function makeDue(idb: MemoryIdb, outboxKey: string) {
  for (const row of idb.rows(accountDatabaseName(outboxKey))) row.nextAttemptAt = 0;
}

/** Long enough for every step the outbox could take by itself to have happened. */
export const settle = (ms = 150) => act(() => new Promise<void>((done) => setTimeout(done, ms)));

export const pageEvent = (type: "pageshow" | "pagehide" | "online") =>
  act(async () => void window.dispatchEvent(new Event(type)));
