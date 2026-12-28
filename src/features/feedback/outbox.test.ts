// @vitest-environment node
// Saving, sending and deleting across tabs (outbox.ts), on the real vendored SDK and one in-memory browser. Two outboxes of one account
// are two tabs: they share the browser's database and its locks, and nothing else. No tab ever hears from another here.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeReport } from "@masra91/framebriar/protocol";
import { createMemoryIdb } from "@/test/memory-idb";
import { installLocks } from "@/test/fake-locks";
import { accountDatabaseName, accountScope } from "./account-scope";
import { loadOutbox } from "./FeedbackAccess";
import { clearClosedOutbox, dropOutboxDatabase, LOCK_WAIT_MS, type Outbox } from "./outbox";

const KEY = "A".repeat(43);
const DB = accountDatabaseName(KEY);

let idb: ReturnType<typeof createMemoryIdb>;
let open: Outbox[] = [];
beforeEach(() => {
  idb = createMemoryIdb();
  vi.stubGlobal("indexedDB", idb.factory);
  installLocks();
});
afterEach(() => {
  open.forEach((box) => box.stop());
  open = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Sent = { report: { id: string }; signal?: AbortSignal };
const receipt = (id: string) => ({ id, status: "ready", gameId: "travel-packing" });

/** A transport whose requests stay open until they are answered, and that never notices being given up. */
function heldTransport() {
  const sent: string[] = [];
  const answers: (() => void)[] = [];
  const send = vi.fn(({ report }: Sent) => {
    sent.push(report.id);
    return new Promise((done) => answers.push(() => done(receipt(report.id))));
  });
  return { send, sent, answer: () => answers.shift()!() };
}
const delivering = () => vi.fn(async ({ report }: Sent) => receipt(report.id));

async function tab(send: unknown = delivering()): Promise<Outbox> {
  const box = await loadOutbox({ outboxKey: KEY, send: send as never, onReceipt: vi.fn() });
  open.push(box!);
  return box!;
}

async function save(box: Outbox): Promise<string> {
  const report = normalizeReport({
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
  const options = { report, media: null, enrollmentRef: accountScope(KEY) };
  return (await box.enqueue({ ...options, includeDiagnostics: false })).id;
}

const kept = () => idb.rows(DB).map((row) => (row.report as { id: string }).id);
const settle = () => new Promise((done) => setTimeout(done, 100));
/** Whether a promise has settled by now. */
async function done(work: Promise<unknown>) {
  let is = false;
  void work.then(() => (is = true));
  await settle();
  return is;
}

describe("a delete while another tab is sending", () => {
  it("waits for the report on its way, and the rest of that tab's list is never sent", async () => {
    const { send, sent, answer } = heldTransport();
    const sender = await tab(send);
    const first = await save(sender);
    await save(sender);
    await save(sender);
    void sender.start();
    await vi.waitFor(() => expect(sent).toEqual([first]));

    const other = await tab();
    const deleting = other.clear();
    expect(await done(deleting)).toBe(false);
    answer();
    expect(await deleting).toBe("deleted");
    expect(kept()).toEqual([]);
    await settle();
    expect(sent).toEqual([first]);
  });

  it("is not called done while that report will not end, and nothing more is sent until it is", async () => {
    const { send, sent, answer } = heldTransport();
    const sender = await tab(send);
    await save(sender);
    await save(sender);
    void sender.start();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    const other = await tab();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const deleting = other.clear();
    await vi.advanceTimersByTimeAsync(LOCK_WAIT_MS + 1000);
    expect(await deleting).toBe("unknown");
    expect(await other.deletePending()).toBe(true);
    vi.useRealTimers();
    answer();
    await settle();
    expect(sent).toHaveLength(1);
    expect(await other.finishDelete()).toBe("deleted");
    expect(kept()).toEqual([]);
  });

  it("a report still waiting for its turn is not sent once its tab has stopped", async () => {
    const send = delivering();
    const sender = await tab(send);
    await save(sender);
    let release!: () => void;
    void navigator.locks.request(
      `feedback-${accountScope(KEY)}`,
      { mode: "exclusive" },
      () => new Promise<void>((free) => (release = free)),
    );
    const sending = sender.start();
    await settle();
    sender.stop();
    release();
    await sending;
    expect(send).not.toHaveBeenCalled();
  });
});

describe("a delete that could not be finished", () => {
  it("is known to every tab and to a new page, and none of them sends or saves", async () => {
    const send = delivering();
    const sibling = await tab(send);
    const id = await save(sibling);
    const deleter = await tab();
    idb.refuse.clear = true;
    expect(await deleter.clear()).toBe("kept");
    deleter.stop();

    const reloaded = await tab(send);
    for (const box of [sibling, reloaded]) {
      expect(await box.deletePending()).toBe(true);
      await box.start();
      await expect(save(box)).rejects.toMatchObject({ code: "storage-unavailable" });
    }
    expect(send).not.toHaveBeenCalled();
    expect(kept()).toEqual([id]);
  });

  it("a report is not sent when the storage cannot say whether it is still wanted", async () => {
    const { send, sent, answer } = heldTransport();
    const box = await tab(send);
    await save(box);
    await save(box);
    void box.start();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    idb.refuse.read = true; // the second report is already in this tab's list
    answer();
    await settle();
    expect(sent).toHaveLength(1);
  });

  it("says so when not even the wish could be stored, and changes nothing", async () => {
    const box = await tab();
    const id = await save(box);
    idb.refuse.write = true;
    expect(await box.clear()).toBe("failed");
    expect(kept()).toEqual([id]);
    expect(await box.deletePending()).toBe(false);
  });
});

describe("two deletes", () => {
  it("a repeat in another tab leaves alone what was saved after the first one finished", async () => {
    const one = await tab();
    const two = await tab();
    await save(one);
    idb.refuse.clear = true;
    expect(await one.clear()).toBe("kept");
    idb.refuse.clear = false;
    expect(await two.finishDelete()).toBe("deleted");
    const newer = await save(two);
    // The first tab still shows its failure, and tries again.
    expect(await one.finishDelete()).toBe("deleted");
    expect(kept()).toEqual([newer]);
  });

  it("a sign-out that outlived its wait does not take away what was saved since", async () => {
    const box = await tab();
    await save(box);
    const outcome = await clearClosedOutbox(idb.factory, KEY);
    expect(outcome).toBe("deleted");
    const newer = await save(box);
    expect(await dropOutboxDatabase(idb.factory, KEY, outcome)).toBe(false);
    expect(kept()).toEqual([newer]);
  });

  it("the database goes when it holds nothing else, or only what was to be deleted", async () => {
    const box = await tab();
    await save(box);
    await settle();
    expect(await dropOutboxDatabase(idb.factory, KEY, "failed")).toBe(true);
    expect(idb.names()).toEqual([]);
    await save(box);
    await settle();
    const outcome = await clearClosedOutbox(idb.factory, KEY);
    expect(await dropOutboxDatabase(idb.factory, KEY, outcome)).toBe(true);
    expect(idb.names()).toEqual([]);
  });

  it("a report being saved when the delete is asked for goes with it, and is not called saved", async () => {
    const box = await tab();
    const other = await tab();
    const saving = save(box).then(
      () => "saved",
      () => "refused",
    );
    expect(await other.clear()).toBe("deleted");
    expect(await saving).toBe("refused");
    expect(kept()).toEqual([]);
    expect(await box.deletePending()).toBe(false);
  });
});

describe("the lock", () => {
  it("lets two tabs send at the same time, and keeps accounts apart", async () => {
    const a = heldTransport();
    const box = await tab(a.send);
    await save(box);
    void box.start();
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    const second = await tab();
    expect(await save(second)).toBeTruthy(); // saving does not wait for a report on its way
    expect(await clearClosedOutbox(idb.factory, "B".repeat(43))).toBe("deleted");
    a.answer();
  });
});
