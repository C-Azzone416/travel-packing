// @vitest-environment jsdom
// A queued report goes out only under the account that queued it, however the session changes. The real provider and the real vendored
// SDK run here; the stand-in server refuses a report whose account is not the signed-in one, as the real route does (routes.test.ts),
// and records both. Reports are always made due first, so "not sent" never just means "not its turn yet".
import { act, waitFor } from "@testing-library/react";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeFeedbackServer, OUTBOX_KEY_A, OUTBOX_KEY_B } from "@/test/fake-feedback-server";
import { makeDue, openTab, pageEvent, queuedIds, settle } from "@/test/feedback-app";
import { createMemoryIdb } from "@/test/memory-idb";
import { accountDatabaseName } from "./account-scope";
import {
  ACCOUNT_ENDING_MS,
  LOOK_AGAIN_MAX_MS,
  LOOK_AGAIN_MS,
  type AccountChannel,
} from "./FeedbackAccess";

vi.mock("next/navigation", () => ({ usePathname: () => "/trips" }));

let idb: ReturnType<typeof createMemoryIdb>;
let server: ReturnType<typeof createFakeFeedbackServer>;
beforeEach(() => {
  idb = createMemoryIdb();
  vi.stubGlobal("indexedDB", idb.factory);
  server = createFakeFeedbackServer({ status: "connected" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A `fetch` whose status answers can be held back, to look at what happens while it is not known who is signed in. */
function heldStatus() {
  let gate: Promise<void> | null = null;
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    if (gate && !input.includes("reports")) await gate;
    return server.fetch(input, init);
  }) as unknown as typeof fetch;
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>((done) => (release = done));
    return () =>
      act(async () => {
        gate = null;
        release();
      });
  };
  return { fetchImpl, hold };
}

function channelStub() {
  const channel: AccountChannel = {
    onmessage: null,
    postMessage: () => undefined,
    close: () => undefined,
  };
  const say = () => act(() => void channel.onmessage?.({ data: "account-ended" } as MessageEvent));
  return { channel, say };
}

/** The first account's tab, with one report that failed once and could be sent now. */
async function tabWithADueReport(options: Partial<Parameters<typeof openTab>[0]> = {}) {
  const tab = await openTab({ server, idb, ...options });
  server.failNext("reports", { kind: "network" });
  const id = await tab.save();
  await waitFor(() => expect(server.count("reports")).toBe(1));
  await settle();
  makeDue(idb, OUTBOX_KEY_A);
  return { ...tab, id };
}

const signInAsB = () => {
  server.state.session = "in";
  server.state.outboxKey = OUTBOX_KEY_B;
};

describe("account switch", () => {
  it("in a tab that has not noticed, the server refuses the report and the tab looks again", async () => {
    const tab = await tabWithADueReport();
    signInAsB();
    await tab.save(); // wakes delivery of both reports with nothing having told this tab
    await waitFor(() => expect(tab.api().scopeKey).toBe(OUTBOX_KEY_B));
    await settle();
    expect(server.count("reports")).toBeGreaterThan(1);
    expect(server.delivered).toEqual([]);

    const mine = await tab.save();
    await waitFor(() => expect(server.delivered).toEqual([mine]));
    expect(server.deliveries).toEqual([
      { id: mine, queuedBy: OUTBOX_KEY_B, account: OUTBOX_KEY_B },
    ]);
    // The first account's reports left this device with the switch, as before.
    expect(idb.names()).not.toContain(accountDatabaseName(OUTBOX_KEY_A));
  });

  it("while the page is asking who is signed in, nothing is sent, whatever the answer turns out to be", async () => {
    const { fetchImpl, hold } = heldStatus();
    const tab = await tabWithADueReport({ fetchImpl });
    const answer = hold();
    signInAsB();
    await pageEvent("pagehide");
    await pageEvent("pageshow");
    await tab.save(); // still possible: it is kept for the first account
    await settle();
    expect(server.count("reports")).toBe(1);
    await answer();
    await waitFor(() => expect(tab.api().scopeKey).toBe(OUTBOX_KEY_B));
    await settle();
    expect(server.count("reports")).toBe(1);
    expect(server.delivered).toEqual([]);
  });

  it("and when it is still the same account, the waiting report then goes out", async () => {
    const { fetchImpl, hold } = heldStatus();
    const tab = await tabWithADueReport({ fetchImpl });
    const answer = hold();
    await pageEvent("pageshow");
    await settle();
    expect(server.count("reports")).toBe(1);
    await answer();
    await waitFor(() => expect(server.delivered).toEqual([tab.id]));
  });
});

describe("sign-out", () => {
  it("in this tab deletes the reports and sends nothing more, even while the session is still open", async () => {
    const tab = await tabWithADueReport();
    await act(() => tab.api().clearLocal());
    await pageEvent("online");
    await pageEvent("pageshow");
    await settle();
    expect(server.count("reports")).toBe(1);
    expect(idb.names()).not.toContain(accountDatabaseName(OUTBOX_KEY_A));
  });

  it("tells the other tabs before it clears anything", async () => {
    const order: string[] = [];
    const channel: AccountChannel = {
      onmessage: null,
      close: () => undefined,
      postMessage: () =>
        void order.push(queuedIds(idb, OUTBOX_KEY_A).length ? "told: still here" : "told: gone"),
    };
    const tab = await tabWithADueReport({ channel });
    await act(() => tab.api().clearLocal());
    expect(order).toEqual(["told: still here", "told: gone"]);
  });
});

describe("several tabs", () => {
  it("a tab told that the account is ending aborts the report it is sending, before it asks anything", async () => {
    const { channel, say } = channelStub();
    const signals: AbortSignal[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      if (!input.includes("reports")) return server.fetch(input, init);
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_done, fail) =>
        signal.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError"))),
      );
    }) as unknown as typeof fetch;
    const tab = await openTab({ server, idb, channel, fetchImpl });
    const id = await tab.save();
    await waitFor(() => expect(signals).toHaveLength(1));
    say();
    expect(signals[0].aborted).toBe(true);
    await settle();
    expect(signals).toHaveLength(1);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([id]);
  });

  it("does not believe an answer that still names the ending account, and goes on only if it did not end", async () => {
    const { channel, say } = channelStub();
    const tab = await tabWithADueReport({ channel });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    say(); // the other tab is still clearing: its session is open for a moment longer
    await act(async () => void (await vi.advanceTimersByTimeAsync(ACCOUNT_ENDING_MS / 2)));
    expect(server.count("status")).toBe(2);
    expect(server.count("reports")).toBe(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(ACCOUNT_ENDING_MS)));
    await waitFor(() => expect(server.delivered).toEqual([tab.id]));
  });

  it("follows a sign-in as someone else at once, with nothing of the first account sent", async () => {
    const { channel, say } = channelStub();
    const tab = await tabWithADueReport({ channel });
    signInAsB();
    say();
    await waitFor(() => expect(tab.api().scopeKey).toBe(OUTBOX_KEY_B));
    await waitFor(() => expect(tab.api().outbox.state).toBe("available"));
    const mine = await tab.save();
    await waitFor(() => expect(server.delivered).toEqual([mine]));
  });
});

describe("reconnect", () => {
  it("sends nothing between the connection coming back and the answer about who is signed in", async () => {
    const { fetchImpl, hold } = heldStatus();
    const tab = await tabWithADueReport({ fetchImpl });
    const answer = hold();
    await pageEvent("online");
    await settle();
    expect(server.count("reports")).toBe(1);
    await answer();
    await waitFor(() => expect(server.delivered).toEqual([tab.id]));
    expect(server.deliveries[0]).toMatchObject({ queuedBy: OUTBOX_KEY_A, account: OUTBOX_KEY_A });
  });

  it("stays stopped while nobody can say who is signed in, and asks again by itself", async () => {
    const tab = await tabWithADueReport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.failNext("status", { kind: "status", status: 503 });
    await pageEvent("online");
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(server.count("reports")).toBe(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    await waitFor(() => expect(server.delivered).toEqual([tab.id]));
  });
});

describe("an answer that cannot name the account", () => {
  it("keeps the queue open but stopped, asks again more and more slowly, and then delivers", async () => {
    let nameless = false;
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const response = await server.fetch(input, init);
      if (!nameless || input.includes("reports")) return response;
      const body = { ...(await response.json()), status: "unavailable", outboxKey: null };
      return Response.json(body);
    }) as unknown as typeof fetch;
    const tab = await tabWithADueReport({ fetchImpl });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    nameless = true;
    await pageEvent("pageshow");
    await waitFor(() => expect(tab.api().status?.canCapture).toBe(false));
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const asked = server.count("status");
    expect(tab.api().scopeKey).toBe(OUTBOX_KEY_A);
    await pass(LOOK_AGAIN_MS + 1000);
    expect(server.count("status")).toBe(asked + 1);
    await pass(LOOK_AGAIN_MS + 1000); // the second wait is twice as long
    expect(server.count("status")).toBe(asked + 1);
    await pass(LOOK_AGAIN_MS);
    expect(server.count("status")).toBe(asked + 2);
    expect(server.count("reports")).toBe(1);
    expect(queuedIds(idb, OUTBOX_KEY_A)).toEqual([tab.id]);

    nameless = false;
    await pass(LOOK_AGAIN_MAX_MS);
    await waitFor(() => expect(server.delivered).toEqual([tab.id]));
  });
});

describe("expired session", () => {
  it("keeps the reports on the device, sends them to nobody, and delivers them when the same account is back", async () => {
    const tab = await tabWithADueReport();
    server.state.session = "out";
    const second = await tab.save();
    await waitFor(() => expect(tab.api().available).toBe(false));
    await settle();
    expect(server.delivered).toEqual([]);
    expect(queuedIds(idb, OUTBOX_KEY_A).sort()).toEqual([tab.id, second].sort());

    makeDue(idb, OUTBOX_KEY_A);
    server.state.session = "in";
    await pageEvent("pageshow");
    await waitFor(() => expect([...server.delivered].sort()).toEqual([tab.id, second].sort()));
    for (const delivery of server.deliveries)
      expect(delivery).toMatchObject({ queuedBy: OUTBOX_KEY_A, account: OUTBOX_KEY_A });
  });

  it("never sends them when someone else signs in instead", async () => {
    const tab = await tabWithADueReport();
    server.state.session = "out";
    await pageEvent("pageshow");
    await waitFor(() => expect(tab.api().available).toBe(false));
    signInAsB();
    await pageEvent("pageshow");
    await waitFor(() => expect(tab.api().scopeKey).toBe(OUTBOX_KEY_B));
    await settle();
    expect(server.delivered).toEqual([]);
    await waitFor(() => expect(idb.names()).not.toContain(accountDatabaseName(OUTBOX_KEY_A)));
  });
});

describe("reports queued before this check existed", () => {
  const oldRow = () => ({
    report: {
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
      notes: "old",
      breadcrumbs: [],
      media: null,
    },
    blob: null,
    attempts: 0,
    nextAttemptAt: 0,
    queuedAt: 1,
  });

  it("carry no owner themselves; the account database they are in does, and only that account sends them", async () => {
    const row = oldRow();
    idb.seedVersion1(accountDatabaseName(OUTBOX_KEY_A), [row]);
    await openTab({ server, idb });
    await waitFor(() =>
      expect(server.deliveries).toEqual([
        { id: row.report.id, queuedBy: OUTBOX_KEY_A, account: OUTBOX_KEY_A },
      ]),
    );
  });

  it("are deleted unsent when another account opens the app", async () => {
    idb.seedVersion1(accountDatabaseName(OUTBOX_KEY_A), [oldRow()]);
    signInAsB();
    await openTab({ server, idb });
    await settle();
    expect(server.count("reports")).toBe(0);
    expect(idb.names()).not.toContain(accountDatabaseName(OUTBOX_KEY_A));
  });

  it("are deleted unsent when nothing says whose they are (the first version's shared database)", async () => {
    const shared = "framebriar-v1-outbox-v2-https%3A%2F%2Fexample.test-travel-packing";
    idb.seedVersion1(shared, [oldRow()]);
    await openTab({ server, idb });
    await settle();
    expect(server.count("reports")).toBe(0);
    expect(idb.names()).not.toContain(shared);
  });
});
