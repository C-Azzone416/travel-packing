import { describe, expect, it } from "vitest";
import { createMemoryTripsSource, type NewToiletryItem } from "./trips-source";
import { sampleLifecycleState } from "./fixtures";

// #553: the memory source's Bathroom-item receipts mirror the server's (toiletry-receipts.test.ts).
const INTENT = "6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60";
const OTHER = "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d";
const item = (over: Partial<NewToiletryItem> = {}): NewToiletryItem =>
  Object.freeze({
    intentId: INTENT,
    name: "Face wash",
    qty: 1,
    packLast: false,
    scope: "remember",
    ...over,
  });

function arrange(ids: string[] = []) {
  let count = 0;
  const source = createMemoryTripsSource(sampleLifecycleState(), {
    now: () => 1,
    newId: () => ids.shift() ?? `wash-${++count}`,
    staples: [],
  });
  const state = () =>
    structuredClone({ trips: source.snapshot(), staples: source.staplesSnapshot() });
  const washes = () =>
    source.snapshot().trips.flatMap((trip) => trip.items.filter((row) => row.name === "Face wash"));
  return { source, state, washes };
}

describe("memory toiletry creation receipts (#553)", () => {
  it("creates once when the same intent is sent twice before either settles", async () => {
    const { source, washes } = arrange();
    const results = await Promise.allSettled([
      source.addToiletryItem("san-diego", item()),
      source.addToiletryItem("san-diego", item()),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(washes()).toHaveLength(1);
    expect(source.staplesSnapshot()).toHaveLength(1);
  });

  it("returns the current trip and Staples on Retry, with no write, no signals and no resurrection", async () => {
    const { source, state, washes } = arrange();
    const first = await source.addToiletryItem("san-diego", item());
    expect(washes()).toHaveLength(1);
    const before = state();
    const replay = await source.addToiletryItem("san-diego", item({ name: "  Face wash " }));
    expect(state()).toEqual(before);
    expect(replay.trip).toEqual(first.trip);
    expect(replay.staples).toEqual(source.staplesSnapshot());
    expect(replay.signals).toEqual({ promptBagPlacement: false, reviewPrompt: false });

    // Later edits, progress and removal stay as they are: the Retry never restores the original.
    const id = washes()[0].id;
    await source.setPacked("san-diego", id, 1);
    const expected = source.staplesSnapshot()[0].revision!;
    await source.removeItem("san-diego", id, "remember", expected);
    const removed = state();
    await source.addToiletryItem("san-diego", item());
    expect(state()).toEqual(removed);
    expect(washes()).toHaveLength(0);
  });

  it.each([
    ["name", { name: "Soap" }],
    ["qty", { qty: 2 }],
    ["pack last", { packLast: true }],
    ["scope", { scope: "this-trip" as const }],
  ])("refuses a changed %s under the same intent as STALE, writing nothing", async (_, change) => {
    const { source, state } = arrange();
    await source.addToiletryItem("san-diego", item());
    const before = state();
    await expect(source.addToiletryItem("san-diego", item(change))).rejects.toThrow("STALE");
    expect(state()).toEqual(before);
  });

  it("refuses the same intent on another trip as STALE, writing nothing", async () => {
    const { source, state } = arrange();
    await source.addToiletryItem("san-diego", item());
    const before = state();
    await expect(source.addToiletryItem("lisbon", item())).rejects.toThrow("STALE");
    expect(state()).toEqual(before);
  });

  it.each([undefined, "", "not-a-uuid", "------------------------------------"])(
    "refuses a missing or malformed intent %j as INVALID_INPUT for both scopes",
    async (intentId) => {
      const { source, state } = arrange();
      const before = state();
      for (const scope of ["this-trip", "remember"] as const)
        await expect(
          source.addToiletryItem("san-diego", { ...item({ scope }), intentId: intentId as string }),
        ).rejects.toThrow("INVALID_INPUT");
      expect(state()).toEqual(before);
    },
  );

  it("records nothing for a refused attempt, so its Retry can still create", async () => {
    const { source, washes } = arrange(["underwear"]);
    await expect(source.addToiletryItem("san-diego", item())).rejects.toThrow();
    expect(washes()).toHaveLength(0);
    await source.addToiletryItem("san-diego", item());
    expect(washes()).toHaveLength(1);
  });

  it("gives a new intent with the same content its own item", async () => {
    const { source, washes } = arrange();
    await source.addToiletryItem("san-diego", item({ scope: "this-trip" }));
    await source.addToiletryItem("san-diego", item({ scope: "this-trip", intentId: OTHER }));
    expect(washes().map((row) => row.id)).toEqual(["wash-1", "wash-2"]);
  });

  it("is NOT_FOUND while the trip is deleted and keeps its receipt for undo", async () => {
    const { source, state, washes } = arrange();
    await source.addToiletryItem("san-diego", item());
    await source.remove("san-diego");
    await expect(source.addToiletryItem("san-diego", item())).rejects.toThrow("NOT_FOUND");
    await source.undoRemove("san-diego");
    const restored = state();
    await source.addToiletryItem("san-diego", item());
    expect(state()).toEqual(restored);
    expect(washes()).toHaveLength(1);
  });
});
