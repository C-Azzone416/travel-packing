import { drizzle } from "drizzle-orm/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedDb, resetData } from "../db/__fixtures__/db";
import * as schema from "../db/schema";
import type { TripItem } from "../../domain/trip";
import type { Db } from "../db/retention";
import {
  CONFIG,
  createFakeAuth,
  makeContext,
  makeStoredTrip,
  newUuid,
  NOW,
  openDurableDb,
  OTHER_OWNER,
  OWNER,
  seedOwner,
  seedTrip,
  signedInAs,
} from "./__fixtures__/seed";
import type { DataContext } from "./context";
import type { Result } from "./result";
import { setDataLogSink } from "./safe-log";
import * as service from "./service";
import * as stapleStore from "./staple-store";
import { loadTrip, loadTrips } from "./trip-store";
import { calculateSuggestions } from "../../domain/calc";
import { previewRecalculation } from "../../domain/recalc-preview";

const LOCATION = {
  id: "sample-b",
  city: "Exampleville",
  region: "Sample Region",
  country: "Sampleland",
  countryCode: "SL",
  label: "Exampleville, Sample Region, Sampleland",
};

// The staples writer can be made to fail, to prove trip + staples commit together.
let failStaples = false;
vi.mock("./staple-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("./staple-store")>();
  return {
    ...original,
    saveStaples: async (...args: Parameters<typeof original.saveStaples>) => {
      if (failStaples) throw new Error("staples write failed for Sampleton");
      return original.saveStaples(...args);
    },
  };
});

// Fault injection for guards that normal inputs cannot reach (a save that loses a race, a missing row after insert,
// a draft the domain refuses even though the input was validated).
const faults = { saveTripFalse: false, loadTripNull: false, domainRefusesDraft: false };
vi.mock("./trip-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("./trip-store")>();
  return {
    ...original,
    saveTrip: async (...args: Parameters<typeof original.saveTrip>) =>
      faults.saveTripFalse ? false : original.saveTrip(...args),
    saveTripAt: async (...args: Parameters<typeof original.saveTripAt>) =>
      faults.saveTripFalse ? null : original.saveTripAt(...args),
    loadTrip: async (...args: Parameters<typeof original.loadTrip>) => {
      return faults.loadTripNull ? null : original.loadTrip(...args);
    },
  };
});
vi.mock("../../domain/trip-lifecycle", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../domain/trip-lifecycle")>();
  return {
    ...original,
    saveDraft: (...args: Parameters<typeof original.saveDraft>) =>
      faults.domainRefusesDraft
        ? ({ ok: false, reason: "INVALID_DATES", state: args[0] } as const)
        : original.saveDraft(...args),
  };
});

let ctx: Awaited<ReturnType<typeof createMigratedDb>>;
const fake = createFakeAuth();
const db = () => ctx.db as unknown as Db;
// Places are resolved server-side from their id (#47); this test world knows exactly one.
const context = () => ({
  ...makeContext(db(), fake),
  resolveLocation: async (id: string) => (id === LOCATION.id ? LOCATION : null),
});
const as = (user: typeof OWNER | null) => signedInAs(fake, user);

// Fixture-only adaptation for legacy content tests. Real conflict oracles call checked APIs directly.
async function fixtureRevision(semanticId: string) {
  if (!fake.current) return null;
  const row = (
    await ctx.client.query<{ id: string; version: number }>(
      "SELECT id, version FROM staples WHERE owner_id = $1 AND semantic_id = $2",
      [fake.current.userId, semanticId],
    )
  ).rows[0];
  return row ? { rowId: row.id, version: row.version } : null;
}
async function writeFixtureStaple(
  context: DataContext,
  staple: { semanticId: string; [key: string]: unknown },
) {
  return service.upsertStapleChecked(context, {
    staple,
    expected: await fixtureRevision(staple.semanticId),
  });
}
async function removeFixtureStaple(context: DataContext, { semanticId }: { semanticId: string }) {
  return service.removeStapleChecked(context, {
    semanticId,
    expected: await fixtureRevision(semanticId),
  });
}

beforeAll(async () => {
  ctx = await createMigratedDb();
});
beforeEach(async () => {
  await resetData(ctx.client);
  as(OWNER);
  failStaples = false;
  Object.assign(faults, {
    saveTripFalse: false,
    loadTripNull: false,
    domainRefusesDraft: false,
  });
  setDataLogSink(() => {});
});
afterEach(() => setDataLogSink());
afterAll(async () => {
  await ctx.client.close();
});

function data<T>(result: Result<T>): T {
  if (!result.ok)
    throw new Error(`expected ok, got ${result.error.code} ${result.error.reason ?? ""}`);
  return result.data;
}
const errorOf = (result: Result<unknown>) => (result.ok ? null : result.error);
const item = (trip: { items: TripItem[] }, id: string) =>
  trip.items.find((entry) => entry.id === id);

/** A trip where everything is packed, the bag is in, and Ready is not yet set. */
async function packedTrip(overrides: Parameters<typeof seedTrip>[2] = {}) {
  const base = makeStoredTrip();
  return seedTrip(db(), OWNER.userId, {
    ...base,
    items: base.items.map((entry) => ({ ...entry, packed: entry.qty })),
    toiletryBagPacked: true,
    ...overrides,
  });
}

// ----------------------------------------------------------------------------------------------------------
// Every owner-scoped operation, called with a trip id (and an item id where needed).

type Operation = [name: string, call: (tripId: string) => Promise<Result<unknown>>];
const OPERATIONS: Operation[] = [
  ["getTrip", (tripId) => service.getTrip(context(), { tripId })],
  ["togglePackedItem", (tripId) => service.togglePackedItem(context(), { tripId, itemId: "tops" })],
  [
    "incrementPackedItem",
    (tripId) => service.incrementPackedItem(context(), { tripId, itemId: "tops" }),
  ],
  [
    "decrementPackedItem",
    (tripId) => service.decrementPackedItem(context(), { tripId, itemId: "tops" }),
  ],
  [
    "setPackedItem",
    (tripId) => service.setPackedItem(context(), { tripId, itemId: "tops", packed: 1 }),
  ],
  [
    "setPackedItems",
    (tripId) =>
      service.setPackedItems(context(), { tripId, entries: [{ itemId: "tops", packed: 1 }] }),
  ],
  ["confirmToiletryBag", (tripId) => service.confirmToiletryBag(context(), { tripId })],
  ["undoToiletryBag", (tripId) => service.undoToiletryBag(context(), { tripId })],
  ["markTripReady", (tripId) => service.markTripReady(context(), { tripId })],
  ["markTripNotReady", (tripId) => service.markTripNotReady(context(), { tripId })],
  [
    "editTripItem",
    (tripId) =>
      service.editTripItem(context(), {
        tripId,
        itemId: "tops",
        name: "Renamed",
        qty: 2,
        timing: "main",
        scope: "remember",
        expected: null,
      }),
  ],
  [
    "removeItemFromTrip",
    (tripId) =>
      service.removeItemFromTrip(context(), {
        tripId,
        itemId: "sunglasses",
        scope: "remember",
        expected: null,
      }),
  ],
  [
    "addToiletryItemToTrip",
    (tripId) =>
      service.addToiletryItemToTrip(context(), {
        intentId: crypto.randomUUID(),
        tripId,
        name: "Floss",
        qty: 1,
        packLast: false,
        scope: "remember",
      }),
  ],
  [
    "addItemToTrip",
    (tripId) =>
      service.addItemToTrip(context(), {
        tripId,
        name: "Camera",
        category: "Tech",
        neededQty: 1,
      }),
  ],
  [
    "updateTripPreferences",
    (tripId) =>
      service.updateTripPreferences(context(), { tripId, config: { ...CONFIG, laundry: true } }),
  ],
  ["setTripTheme", (tripId) => service.setTripTheme(context(), { tripId, theme: "beach" })],
  ["acceptTripWeather", (tripId) => service.acceptTripWeather(context(), { tripId })],
  ["skipTripWeather", (tripId) => service.skipTripWeather(context(), { tripId })],
  ["reviewTripWeatherAgain", (tripId) => service.reviewTripWeatherAgain(context(), { tripId })],
  ["archiveTrip", (tripId) => service.archiveTrip(context(), { tripId })],
  ["restoreArchivedTrip", (tripId) => service.restoreArchivedTrip(context(), { tripId })],
  ["removeTrip", (tripId) => service.removeTrip(context(), { tripId })],
  ["undoRemoveTrip", (tripId) => service.undoRemoveTrip(context(), { tripId })],
  [
    "copyTrip (source)",
    (tripId) =>
      service.copyTrip(context(), {
        sourceId: tripId,
        location: LOCATION,
        start: "2030-06-01",
        end: "2030-06-04",
      }),
  ],
];

async function snapshot(ownerId: string) {
  const trips = await loadTrips(db(), ownerId, { filter: "live" });
  const staples = (
    await ctx.client.query('SELECT * FROM "staples" WHERE "owner_id" = $1 ORDER BY semantic_id', [
      ownerId,
    ])
  ).rows;
  return JSON.stringify({ trips, staples });
}

describe("signed out: every operation is refused and nothing is written", () => {
  it.each(OPERATIONS)("%s", async (_name, call) => {
    const trip = await seedTrip(db(), OWNER.userId);
    const before = await snapshot(OWNER.userId);
    as(null);
    expect(errorOf(await call(trip.id))?.code).toBe("UNAUTHENTICATED");
    as(OWNER);
    expect(await snapshot(OWNER.userId)).toBe(before);
  });

  it.each([
    ["listTrips", () => service.listTrips(context())],
    ["listStaplesForOwner", () => service.listStaplesForOwner(context())],
    [
      "upsertStaple",
      () =>
        writeFixtureStaple(context(), {
          semanticId: "x",
          name: "X",
          category: "Tech",
          qty: 1,
          cadence: "per trip",
          packLast: false,
        }),
    ],
    ["listRecentlyDeletedTrips", () => service.listRecentlyDeletedTrips(context())],
    [
      "createTrip",
      () =>
        service.createTrip(context(), {
          location: LOCATION,
          start: "2030-06-01",
          end: "2030-06-04",
          config: CONFIG,
        }),
    ],
  ])("%s", async (_name, call) => {
    as(null);
    expect(errorOf(await call())?.code).toBe("UNAUTHENTICATED");
    expect((await ctx.client.query('SELECT 1 FROM "staples"')).rows).toEqual([]);
  });
});

describe("a non-allowlisted account is refused and signed out", () => {
  it.each(OPERATIONS)("%s", async (_name, call) => {
    const trip = await seedTrip(db(), OWNER.userId);
    as({ userId: "intruder", email: "intruder@example.test" });
    expect(errorOf(await call(trip.id))?.code).toBe("FORBIDDEN");
    expect(fake.current).toBeNull();
  });
});

describe("cross-user: user B cannot touch user A's trips or staples", () => {
  it.each(OPERATIONS)("%s -> NOT_FOUND and A's data is unchanged", async (_name, call) => {
    const trip = await seedTrip(db(), OWNER.userId);
    await seedOwner(db(), OTHER_OWNER.userId);
    const before = await snapshot(OWNER.userId);
    as(OTHER_OWNER);
    expect(errorOf(await call(trip.id))?.code).toBe("NOT_FOUND");
    expect(await snapshot(OWNER.userId)).toBe(before);
    expect(await loadTrips(db(), OTHER_OWNER.userId, { filter: "live" })).toEqual([]);
  });

  it("lists and staples are per-owner", async () => {
    await seedTrip(db(), OWNER.userId);
    data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    as(OTHER_OWNER);
    expect(data(await service.listTrips(context()))).toEqual([]);
    const theirs = data(await service.listStaplesForOwner(context()));
    expect(theirs).toEqual([]);
    data(
      await writeFixtureStaple(context(), {
        semanticId: "hat",
        name: "Hat",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    const total = (
      await ctx.client.query<{ owner_id: string }>('SELECT DISTINCT owner_id FROM "staples"')
    ).rows;
    expect(total.map((row) => row.owner_id).sort()).toEqual(
      [OWNER.userId, OTHER_OWNER.userId].sort(),
    );
  });

  it("upserting a staple only affects the caller's staples", async () => {
    data(await service.listStaplesForOwner(context()));
    as(OTHER_OWNER);
    data(await service.listStaplesForOwner(context()));
    data(
      await writeFixtureStaple(context(), {
        semanticId: "socks",
        name: "Socks",
        category: "Clothing",
        qty: 9,
        cadence: "per day",
        packLast: false,
      }),
    );
    as(OWNER);
    expect(
      data(await service.listStaplesForOwner(context())).find((staple) => staple.id === "socks")
        ?.qty,
    ).toBeUndefined();
  });
});

describe("every exported entry point is owner-gated (new ones cannot skip this)", () => {
  // Authorization runs before validation, so no input is needed to prove the gate: whatever the arguments,
  // a signed-out caller gets UNAUTHENTICATED and a non-allowlisted caller gets FORBIDDEN. Enumerating the module's
  // exports means a function added later is covered automatically.
  type EntryPoint = (context: DataContext, input?: unknown) => Promise<Result<unknown>>;
  const entryPoints = Object.entries(service).filter(
    ([, value]) => typeof value === "function",
  ) as unknown as [string, EntryPoint][];

  it("finds the entry points", () => {
    expect(entryPoints.length).toBeGreaterThanOrEqual(25);
  });

  it.each(entryPoints)("%s: signed out -> UNAUTHENTICATED", async (_name, call) => {
    as(null);
    expect(errorOf(await call(context(), {}))?.code).toBe("UNAUTHENTICATED");
    expect(errorOf(await call(context(), undefined))?.code).toBe("UNAUTHENTICATED");
  });

  it.each(entryPoints)("%s: not allowlisted -> FORBIDDEN, session ended", async (_name, call) => {
    as({ userId: "intruder", email: "intruder@example.test" });
    expect(errorOf(await call(context(), {}))?.code).toBe("FORBIDDEN");
    expect(fake.current).toBeNull();
  });

  it.each(entryPoints)("%s: never reaches the database when refused", async (_name, call) => {
    as(null);
    const before = await snapshot(OWNER.userId);
    await call(context(), { tripId: newUuid() });
    expect(await snapshot(OWNER.userId)).toBe(before);
    expect((await ctx.client.query('SELECT 1 FROM "users"')).rows).toEqual([]);
  });
});

describe("input validation", () => {
  it.each([
    ["bad trip id", () => service.getTrip(context(), { tripId: "not-a-uuid" }), ["tripId"]],
    [
      "missing item id",
      () => service.togglePackedItem(context(), { tripId: newUuid() }),
      ["itemId"],
    ],
    [
      "negative packed",
      () => service.setPackedItem(context(), { tripId: newUuid(), itemId: "tops", packed: -1 }),
      ["packed"],
    ],
    [
      "fractional qty",
      () =>
        service.editTripItem(context(), {
          tripId: newUuid(),
          itemId: "tops",
          name: "x",
          qty: 1.5,
          timing: "main",
          scope: "this-trip",
        }),
      ["qty"],
    ],
    [
      "blank name",
      () =>
        service.editTripItem(context(), {
          tripId: newUuid(),
          itemId: "tops",
          name: "  ",
          qty: 1,
          timing: "main",
          scope: "this-trip",
        }),
      ["name"],
    ],
    [
      "unknown scope",
      () =>
        service.removeItemFromTrip(context(), {
          tripId: newUuid(),
          itemId: "tops",
          scope: "everywhere",
        }),
      ["scope"],
    ],
    [
      "occasion count 9",
      () =>
        service.updateTripPreferences(context(), {
          tripId: newUuid(),
          config: { ...CONFIG, occasionCount: 9 },
        }),
      ["config.occasionCount"],
    ],
    [
      "unknown staple category",
      () =>
        writeFixtureStaple(context(), {
          semanticId: "x",
          name: "X",
          category: "Gadgets",
          qty: 1,
          cadence: "per trip",
          packLast: false,
        }),
      ["staple.category"],
    ],
    [
      "unknown staple group",
      () =>
        writeFixtureStaple(context(), {
          semanticId: "x",
          name: "X",
          category: "Tech",
          qty: 1,
          cadence: "per trip",
          packLast: false,
          groupId: "mystery",
        }),
      ["staple.groupId"],
    ],
    [
      "Smart quantity on an unsupported custom item",
      () =>
        writeFixtureStaple(context(), {
          semanticId: "custom-book",
          name: "Book",
          category: "Other essentials",
          qty: 1,
          cadence: "smart",
          packLast: false,
        }),
      ["staple.cadence"],
    ],
    ["extra input to a no-input call", () => service.getTrip(context(), null), ["(root)"]],
  ])("%s -> INVALID_INPUT with field paths", async (_name, call, fields) => {
    const error = errorOf(await call());
    expect(error).toMatchObject({ code: "INVALID_INPUT", fields });
  });
});

describe("reading", () => {
  it("lists the owner's live trips and gets one by id", async () => {
    const a = await seedTrip(db(), OWNER.userId, { destination: "A" });
    const listed = data(await service.listTrips(context()));
    expect(listed.map((trip) => trip.id)).toEqual([a.id]);
    expect(data(await service.getTrip(context(), { tripId: a.id })).destination).toBe("A");
    expect(errorOf(await service.getTrip(context(), { tripId: newUuid() }))?.code).toBe(
      "NOT_FOUND",
    );
  });

  it("keeps an uninitialized or deliberately empty Staples list empty", async () => {
    const first = data(await service.listStaplesForOwner(context()));
    const second = data(await service.listStaplesForOwner(context()));
    expect(first).toEqual([]);
    expect(second).toEqual(first);
  });
});

describe("packing progress", () => {
  it("toggles an item and reports the review prompt when the last item is packed", async () => {
    const base = makeStoredTrip();
    const almost = base.items.map((entry) => ({
      ...entry,
      packed: entry.id === "tops" ? 0 : entry.qty,
    }));
    const trip = await seedTrip(db(), OWNER.userId, {
      ...base,
      items: almost,
      toiletryBagPacked: true,
    });
    const result = data(
      await service.togglePackedItem(context(), { tripId: trip.id, itemId: "tops" }),
    );
    const tops = item(result.trip, "tops");
    expect(tops?.packed).toBe(tops?.qty);
    expect(result.trip.ready).toBe(false);
    expect(result.signals?.reviewPrompt).toBe(true);
    const stored = item((await loadTrip(db(), OWNER.userId, trip.id))!, "tops");
    expect(stored?.packed).toBe(stored?.qty);
  });

  it("increments, decrements, and sets within 0..qty and persists each", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const call = async (fn: typeof service.incrementPackedItem) =>
      data(await fn(context(), { tripId: trip.id, itemId: "tops" }));
    expect(item((await call(service.incrementPackedItem)).trip, "tops")).toMatchObject({
      packed: 1,
    });
    expect(item((await call(service.incrementPackedItem)).trip, "tops")).toMatchObject({
      packed: 2,
    });
    expect(item((await call(service.decrementPackedItem)).trip, "tops")).toMatchObject({
      packed: 1,
    });
    const set = data(
      await service.setPackedItem(context(), { tripId: trip.id, itemId: "tops", packed: 99 }),
    );
    expect(item(set.trip, "tops")?.packed).toBe(item(set.trip, "tops")?.qty);
  });

  it("unchecking revokes Ready", async () => {
    const trip = await packedTrip({ ready: true });
    const result = data(
      await service.togglePackedItem(context(), { tripId: trip.id, itemId: "tops" }),
    );
    expect(result.trip.ready).toBe(false);
    expect((await loadTrip(db(), OWNER.userId, trip.id))?.ready).toBe(false);
  });

  it("an unknown item is NOT_FOUND", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(
      errorOf(await service.togglePackedItem(context(), { tripId: trip.id, itemId: "nope" }))?.code,
    ).toBe("REJECTED");
  });
});

describe("toiletry bag and Ready", () => {
  it("refuses to confirm the bag while Bathroom contents are incomplete", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(errorOf(await service.confirmToiletryBag(context(), { tripId: trip.id }))).toMatchObject(
      {
        code: "REJECTED",
        reason: "CONTENTS_INCOMPLETE",
      },
    );
  });

  it("confirms the bag once contents are checked, undoes it (revoking Ready), and persists both", async () => {
    const base = makeStoredTrip();
    const items = base.items.map((entry) => ({ ...entry, packed: entry.groupId ? entry.qty : 0 }));
    const trip = await seedTrip(db(), OWNER.userId, { ...base, items });
    expect(
      data(await service.confirmToiletryBag(context(), { tripId: trip.id })).trip.toiletryBagPacked,
    ).toBe(true);
    expect((await loadTrip(db(), OWNER.userId, trip.id))?.toiletryBagPacked).toBe(true);

    await ctx.client.query('UPDATE "trips" SET "ready" = true');
    const undone = data(await service.undoToiletryBag(context(), { tripId: trip.id }));
    expect(undone.trip).toMatchObject({ toiletryBagPacked: false, ready: false });
  });

  it("markReady is refused until everything is packed, then explicit, and markNotReady keeps progress", async () => {
    const unpacked = await seedTrip(db(), OWNER.userId);
    expect(errorOf(await service.markTripReady(context(), { tripId: unpacked.id }))).toMatchObject({
      code: "REJECTED",
      reason: "NOT_ALL_PACKED",
    });

    const packed = await packedTrip();
    expect(data(await service.markTripReady(context(), { tripId: packed.id })).trip.ready).toBe(
      true,
    );
    const notReady = data(await service.markTripNotReady(context(), { tripId: packed.id }));
    expect(notReady.trip.ready).toBe(false);
    expect(notReady.trip.items.every((entry) => entry.packed === entry.qty)).toBe(true);
    expect((await loadTrip(db(), OWNER.userId, packed.id))?.ready).toBe(false);
  });
});

describe("item operations", () => {
  it("this-trip edits change only that trip", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.listStaplesForOwner(context()));
    const before = await ctx.client.query('SELECT * FROM "staples" ORDER BY semantic_id');
    const result = data(
      await service.editTripItem(context(), {
        tripId: trip.id,
        itemId: "tops",
        name: "My tops",
        qty: 3,
        timing: "packlast",
        scope: "this-trip",
      }),
    );
    expect(item(result.trip, "tops")).toMatchObject({
      name: "My tops",
      qty: 3,
      section: "packlast",
      userEdited: true,
    });
    expect((await ctx.client.query('SELECT * FROM "staples" ORDER BY semantic_id')).rows).toEqual(
      before.rows,
    );
  });

  it("remember edits update the staple (new version) but leave an existing trip's items alone: snapshots", async () => {
    data(await service.listStaplesForOwner(context()));
    const history = await seedTrip(db(), OWNER.userId, { destination: "History" });
    const editing = await seedTrip(db(), OWNER.userId, { destination: "Editing" });
    const historyBefore = JSON.stringify(await loadTrip(db(), OWNER.userId, history.id));

    data(
      await service.editTripItem(context(), {
        tripId: editing.id,
        itemId: "last-laptop",
        name: "Work laptop",
        qty: 1,
        timing: "main",
        scope: "remember",
        expected: null,
      }),
    );

    const laptop = (
      await ctx.client.query<{ name: string; pack_last: boolean; version: number }>(
        `SELECT name, pack_last, version FROM "staples" WHERE semantic_id = 'last-laptop'`,
      )
    ).rows[0];
    expect(laptop).toEqual({ name: "Work laptop", pack_last: false, version: 1 });
    expect(JSON.stringify(await loadTrip(db(), OWNER.userId, history.id))).toBe(historyBefore);
    expect(item((await loadTrip(db(), OWNER.userId, history.id))!, "last-laptop")).toMatchObject({
      name: "Laptop",
      section: "packlast",
    });
  });

  it("maps a missing item to NOT_FOUND and a domain refusal to REJECTED", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(
      errorOf(
        await service.editTripItem(context(), {
          tripId: trip.id,
          itemId: "nope",
          name: "x",
          qty: 1,
          timing: "main",
          scope: "this-trip",
        }),
      )?.code,
    ).toBe("NOT_FOUND");
    expect(
      errorOf(
        await service.editTripItem(context(), {
          tripId: trip.id,
          itemId: "tops",
          name: "x",
          qty: 1,
          timing: "return",
          scope: "this-trip",
        }),
      ),
    ).toMatchObject({
      code: "REJECTED",
      reason: "INVALID_TIMING",
    });
    expect(
      errorOf(
        await service.removeItemFromTrip(context(), {
          tripId: trip.id,
          itemId: "nope",
          scope: "this-trip",
        }),
      )?.code,
    ).toBe("NOT_FOUND");
  });

  it("removing an optional Nice suggestion suppresses it, and remember also drops the staple", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.listStaplesForOwner(context()));
    const removed = data(
      await service.removeItemFromTrip(context(), {
        tripId: trip.id,
        itemId: "nice-shoes",
        scope: "this-trip",
      }),
    );
    expect(item(removed.trip, "nice-shoes")).toBeUndefined();
    const reloaded = (await loadTrip(db(), OWNER.userId, trip.id))!;
    expect(reloaded.suppressedSuggestions).toEqual({ "nice-shoes": true });

    data(
      await service.removeItemFromTrip(context(), {
        tripId: trip.id,
        itemId: "sunglasses",
        scope: "remember",
        expected: null,
      }),
    );
    const staples = data(await service.listStaplesForOwner(context()));
    expect(staples.some((staple) => staple.id === "sunglasses")).toBe(false);
  });

  it("adds a Bathroom item, invalidating the bag and Ready, and remembers it as a staple", async () => {
    const trip = await packedTrip({ ready: true });
    const result = data(
      await service.addToiletryItemToTrip(context(), {
        intentId: crypto.randomUUID(),
        tripId: trip.id,
        name: "  Floss ",
        qty: 2,
        packLast: true,
        scope: "remember",
      }),
    );
    const added = result.trip.items.find((entry) => entry.name === "Floss");
    expect(added).toMatchObject({
      qty: 2,
      packed: 0,
      section: "packlast",
      groupId: "toiletry-bag",
      category: "Toiletries",
    });
    expect(result.trip).toMatchObject({ ready: false, toiletryBagPacked: false });
    const staples = data(await service.listStaplesForOwner(context()));
    expect(staples.find((staple) => staple.name === "Floss")).toMatchObject({
      qty: 2,
      groupId: "toiletry-bag",
      packLast: true,
    });
  });

  it("this-trip Bathroom additions create no staple", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const before = data(await service.listStaplesForOwner(context())).length;
    data(
      await service.addToiletryItemToTrip(context(), {
        intentId: crypto.randomUUID(),
        tripId: trip.id,
        name: "Floss",
        qty: 1,
        packLast: false,
        scope: "this-trip",
      }),
    );
    expect(data(await service.listStaplesForOwner(context())).length).toBe(before);
  });

  it("recalculates when preferences change and persists the new quantities", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const result = data(
      await service.updateTripPreferences(context(), {
        tripId: trip.id,
        config: { ...CONFIG, laundry: true, niceAttire: false },
      }),
    );
    expect(result.trip.config).toMatchObject({ laundry: true, niceAttire: false });
    expect(item(result.trip, "nice-top")).toBeUndefined();
    const reloaded = (await loadTrip(db(), OWNER.userId, trip.id))!;
    expect(reloaded.config.niceAttire).toBe(false);
    expect(Object.keys(reloaded.suggestionMemory)).toContain("nice-top");
    expect(reloaded.ready).toBe(false);
  });

  it("persists exactly the previewed rows while preserving fixed snapshots and recalculating Smart Staples", async () => {
    for (const staple of [
      {
        semanticId: "tops",
        name: "My shirts",
        category: "Clothing",
        qty: 1,
        cadence: "smart",
        packLast: false,
      },
      {
        semanticId: "medicine",
        name: "Medicine",
        category: "Other essentials",
        qty: 2,
        cadence: "per day",
        packLast: true,
      },
    ] as const) {
      data(await writeFixtureStaple(context(), staple));
    }
    const created = data(
      await service.createTrip(context(), {
        location: LOCATION,
        start: "2030-03-15",
        end: "2030-03-20",
        config: CONFIG,
      }),
    );
    data(
      await service.addItemToTrip(context(), {
        tripId: created.id,
        name: "Camera",
        category: "Tech",
        neededQty: 1,
      }),
    );
    const before = (await loadTrip(db(), OWNER.userId, created.id))!;
    const nextConfig = { ...CONFIG, laundry: true };
    const preview = previewRecalculation(before, nextConfig, calculateSuggestions);

    const applied = data(
      await service.updateTripPreferences(context(), {
        tripId: before.id,
        config: nextConfig,
        basedOn: before.updatedAt,
      }),
    );
    const reloaded = (await loadTrip(db(), OWNER.userId, before.id))!;

    expect(applied.trip.items).toEqual(preview.next.items);
    expect(reloaded.items).toEqual(preview.next.items);
    expect(item(reloaded, "tops")).toMatchObject({
      name: "My shirts",
      stapleCadence: "smart",
    });
    expect(item(reloaded, "medicine")).toMatchObject({
      qty: 12,
      section: "packlast",
      stapleCadence: "per day",
    });
    expect(reloaded.items.find((entry) => entry.name === "Camera")).toEqual(
      before.items.find((entry) => entry.name === "Camera"),
    );
  });
});

describe("cubes: add into a cube, move, Morning of (#385)", () => {
  it("adds an item into the cube it is given and persists it", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const result = data(
      await service.addItemToTrip(context(), {
        tripId: trip.id,
        name: "Pillow",
        category: "Accessories",
        neededQty: 1,
        cube: "tech",
      }),
    );
    const added = result.trip.items.find((entry) => entry.name === "Pillow")!;
    expect(added.cube).toBe("tech");
    const stored = await loadTrip(db(), OWNER.userId, trip.id);
    expect(stored?.items.find((entry) => entry.id === added.id)?.cube).toBe("tech");
  });

  it("names the cube field when it is not one", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const result = await service.addItemToTrip(context(), {
      tripId: trip.id,
      name: "Pillow",
      category: "Accessories",
      neededQty: 1,
      cube: "attic",
    });
    expect(errorOf(result)?.code).toBe("INVALID_INPUT");
  });

  it("moves an item to another cube without touching its packed count or Ready", async () => {
    const trip = await seedTrip(db(), OWNER.userId, { ready: true });
    const item = trip.items[0];
    const result = data(
      await service.moveItemInTrip(context(), { tripId: trip.id, itemId: item.id, cube: "tech" }),
    );
    const moved = result.trip.items.find((entry) => entry.id === item.id)!;
    expect(moved.cube).toBe("tech");
    expect(moved.packed).toBe(item.packed);
    expect(result.trip.ready).toBe(true);
    const stored = await loadTrip(db(), OWNER.userId, trip.id);
    expect(stored?.items.find((entry) => entry.id === item.id)?.cube).toBe("tech");
  });

  it("says NOT_FOUND for a missing item, INVALID_INPUT for a bad cube, NOT_FOUND for another trip", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const missing = await service.moveItemInTrip(context(), {
      tripId: trip.id,
      itemId: "nope",
      cube: "tech",
    });
    expect(errorOf(missing)?.code).toBe("NOT_FOUND");
    const bad = await service.moveItemInTrip(context(), {
      tripId: trip.id,
      itemId: trip.items[0].id,
      cube: "attic",
    });
    expect(errorOf(bad)?.code).toBe("INVALID_INPUT");
    const other = await service.moveItemInTrip(context(), {
      tripId: newUuid(),
      itemId: "x",
      cube: "tech",
    });
    expect(errorOf(other)?.code).toBe("NOT_FOUND");
  });

  it("flags and unflags a cube Morning of, and saves it", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const on = data(
      await service.setTripMorningOf(context(), { tripId: trip.id, cube: "tech", on: true }),
    );
    expect(on.trip.morningOfCubes).toContain("tech");
    expect((await loadTrip(db(), OWNER.userId, trip.id))?.morningOfCubes).toContain("tech");
    const off = data(
      await service.setTripMorningOf(context(), { tripId: trip.id, cube: "tech", on: false }),
    );
    expect(off.trip.morningOfCubes).not.toContain("tech");
  });
});

describe("setPackedItems (All in and Undo, #386)", () => {
  it("saves every entry in one transaction and persists them", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const open = trip.items.filter((entry) => entry.packed < entry.qty).slice(0, 3);
    expect(open.length).toBeGreaterThan(1);
    const result = data(
      await service.setPackedItems(context(), {
        tripId: trip.id,
        entries: open.map((entry) => ({ itemId: entry.id, packed: entry.qty })),
      }),
    );
    for (const entry of open)
      expect(result.trip.items.find((one) => one.id === entry.id)?.packed).toBe(entry.qty);
    const stored = await loadTrip(db(), OWNER.userId, trip.id);
    for (const entry of open)
      expect(stored?.items.find((one) => one.id === entry.id)?.packed).toBe(entry.qty);
  });

  it("saves none of them when one entry is unknown (no half-packed cube)", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const open = trip.items.filter((entry) => entry.packed < entry.qty)[0];
    const before = JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id));
    const result = await service.setPackedItems(context(), {
      tripId: trip.id,
      entries: [
        { itemId: open.id, packed: open.qty },
        { itemId: "no-such-item", packed: 1 },
      ],
    });
    expect(errorOf(result)?.code).toBe("REJECTED");
    expect(JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id))).toBe(before);
  });

  it("refuses an empty list, more than 200 entries and a bad count", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const entry = { itemId: trip.items[0].id, packed: 1 };
    for (const entries of [
      [],
      Array.from({ length: 201 }, () => entry),
      [{ ...entry, packed: -1 }],
    ])
      expect(
        errorOf(await service.setPackedItems(context(), { tripId: trip.id, entries }))?.code,
      ).toBe("INVALID_INPUT");
  });

  it("another owner's trip is NOT_FOUND and stays unchanged", async () => {
    const theirs = await seedTrip(db(), OTHER_OWNER.userId);
    as(OWNER);
    const before = JSON.stringify(await loadTrip(db(), OTHER_OWNER.userId, theirs.id));
    const result = await service.setPackedItems(context(), {
      tripId: theirs.id,
      entries: [{ itemId: theirs.items[0].id, packed: theirs.items[0].qty }],
    });
    expect(errorOf(result)?.code).toBe("NOT_FOUND");
    expect(JSON.stringify(await loadTrip(db(), OTHER_OWNER.userId, theirs.id))).toBe(before);
  });
});

describe("addItemToTrip (#147)", () => {
  const camera = { name: "Camera", category: "Tech", neededQty: 2 };

  it("adds an unpacked item of the given category and quantity, revokes Ready, and persists it", async () => {
    const trip = await seedTrip(db(), OWNER.userId, { ready: true });
    const result = data(await service.addItemToTrip(context(), { tripId: trip.id, ...camera }));
    const added = result.trip.items.find((entry) => entry.name === "Camera")!;
    expect(added).toMatchObject({ category: "Tech", qty: 2, packed: 0, section: "main" });
    expect(added.id).toMatch(/^custom-/);
    expect(result.trip.ready).toBe(false);
    const stored = await loadTrip(db(), OWNER.userId, trip.id);
    expect(stored?.items.find((entry) => entry.id === added.id)).toMatchObject({
      qty: 2,
      packed: 0,
    });
    expect(stored?.items).toHaveLength(trip.items.length + 1);
  });

  it("does not touch the owner's staples", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.listStaplesForOwner(context()));
    const before = await ctx.client.query('SELECT * FROM "staples" ORDER BY semantic_id');
    data(await service.addItemToTrip(context(), { tripId: trip.id, ...camera }));
    expect((await ctx.client.query('SELECT * FROM "staples" ORDER BY semantic_id')).rows).toEqual(
      before.rows,
    );
  });

  it("never adds a second row for an item that is there: REJECTED with reason EXISTS, nothing saved", async () => {
    const trip = await seedTrip(db(), OWNER.userId, { ready: true });
    data(await service.addItemToTrip(context(), { tripId: trip.id, ...camera }));
    const before = JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id));
    for (const name of ["Camera", "  camera ", "CAMÉRA".replace("É", "E")]) {
      const again = await service.addItemToTrip(context(), { tripId: trip.id, ...camera, name });
      expect(errorOf(again)).toMatchObject({ code: "REJECTED", reason: "EXISTS" });
    }
    expect(JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id))).toBe(before);
  });

  it("refuses a calculated item that is already on the list, in its own category", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const socks = trip.items.find((entry) => entry.id === "socks")!;
    const again = await service.addItemToTrip(context(), {
      tripId: trip.id,
      name: socks.name,
      category: socks.category,
      neededQty: 1,
    });
    expect(errorOf(again)).toMatchObject({ code: "REJECTED", reason: "EXISTS" });
  });

  it.each([
    ["an unknown category", { category: "Gadgets" }, "category"],
    ["the Bathroom category (its own flow)", { category: "Bathroom" }, "category"],
    ["a blank name", { name: "   " }, "name"],
    ["a name over 120 characters", { name: "x".repeat(121) }, "name"],
    ["a zero quantity", { neededQty: 0 }, "neededQty"],
    ["a quantity over 999", { neededQty: 1000 }, "neededQty"],
    ["a fractional quantity", { neededQty: 1.5 }, "neededQty"],
    ["a text quantity", { neededQty: "2" }, "neededQty"],
  ])(
    "rejects %s as INVALID_INPUT naming the field, and saves nothing",
    async (_label, bad, field) => {
      const trip = await seedTrip(db(), OWNER.userId);
      const before = JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id));
      const result = await service.addItemToTrip(context(), { tripId: trip.id, ...camera, ...bad });
      expect(errorOf(result)).toMatchObject({ code: "INVALID_INPUT", fields: [field] });
      expect(JSON.stringify(await loadTrip(db(), OWNER.userId, trip.id))).toBe(before);
    },
  );

  it("answers NOT_FOUND for a missing trip id, a malformed one is INVALID_INPUT", async () => {
    expect(
      errorOf(await service.addItemToTrip(context(), { tripId: newUuid(), ...camera }))?.code,
    ).toBe("NOT_FOUND");
    expect(
      errorOf(await service.addItemToTrip(context(), { tripId: "nope", ...camera }))?.code,
    ).toBe("INVALID_INPUT");
  });

  it("another owner's trip is NOT_FOUND and stays unchanged", async () => {
    const theirs = await seedTrip(db(), OTHER_OWNER.userId);
    as(OWNER);
    const before = JSON.stringify(await loadTrip(db(), OTHER_OWNER.userId, theirs.id));
    expect(
      errorOf(await service.addItemToTrip(context(), { tripId: theirs.id, ...camera }))?.code,
    ).toBe("NOT_FOUND");
    expect(JSON.stringify(await loadTrip(db(), OTHER_OWNER.userId, theirs.id))).toBe(before);
  });
});

describe("weather (simulated)", () => {
  it("accept adds exactly one umbrella and revokes Ready; skip adds nothing; review again resets", async () => {
    const trip = await packedTrip({ ready: true });
    const accepted = data(await service.acceptTripWeather(context(), { tripId: trip.id }));
    expect(accepted.trip.items.filter((entry) => entry.id === "weather-umbrella")).toHaveLength(1);
    expect(accepted.trip).toMatchObject({ ready: false, weather: { status: "accepted" } });
    data(await service.acceptTripWeather(context(), { tripId: trip.id }));
    expect(
      (await loadTrip(db(), OWNER.userId, trip.id))!.items.filter(
        (entry) => entry.id === "weather-umbrella",
      ),
    ).toHaveLength(1);

    const pending = data(await service.reviewTripWeatherAgain(context(), { tripId: trip.id }));
    expect(pending.trip.weather.status).toBe("pending");
    expect(pending.trip.items.filter((entry) => entry.id === "weather-umbrella")).toHaveLength(1);

    const other = await seedTrip(db(), OWNER.userId);
    const skipped = data(await service.skipTripWeather(context(), { tripId: other.id }));
    expect(skipped.trip.weather.status).toBe("skipped");
    expect(item(skipped.trip, "weather-umbrella")).toBeUndefined();
  });
});

describe("staples", () => {
  it("upsertStaple creates then updates, bumping the version", async () => {
    const created = data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    expect(created.find((staple) => staple.id === "scarf")).toMatchObject({ qty: 1 });
    const updated = data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Wool scarf",
        category: "Accessories",
        qty: 2,
        cadence: "per trip",
        packLast: true,
        groupId: "toiletry-bag",
      }),
    );
    expect(updated.find((staple) => staple.id === "scarf")).toMatchObject({
      name: "Wool scarf",
      qty: 2,
      packLast: true,
      groupId: "toiletry-bag",
    });
    const row = (
      await ctx.client.query<{ version: number }>(
        `SELECT version FROM "staples" WHERE semantic_id = 'scarf'`,
      )
    ).rows[0];
    expect(row.version).toBe(2);
  });

  it("starts uninitialized and atomically completes an intentionally empty setup", async () => {
    const initial = data(await service.getStaplesSetup(context()));
    expect(initial).toEqual({ state: "incomplete", reminderDismissed: false, staples: [] });

    const completed = data(
      await service.saveStaplesSetup(context(), { baseline: [], staples: [] }),
    );
    expect(completed).toEqual({ state: "completed", reminderDismissed: false, staples: [] });
    expect(data(await service.getStaplesSetup(context()))).toEqual(completed);
  });

  it("saves a chosen setup idempotently and never creates unselected suggestions", async () => {
    const request = {
      baseline: [],
      staples: [
        {
          semanticId: "underwear",
          name: "Underwear",
          category: "Clothing",
          qty: 1,
          cadence: "smart",
          packLast: false,
        },
      ],
    };
    const first = data(await service.saveStaplesSetup(context(), request));
    const second = data(
      await service.saveStaplesSetup(context(), {
        ...request,
        baseline: first.staples.map((entry) => ({
          semanticId: entry.id,
          revision: entry.revision!,
        })),
      }),
    );
    expect(first).toEqual(second);
    expect(second.staples.map((entry) => entry.id)).toEqual(["underwear"]);
    const versions = await ctx.client.query<{ version: number }>(
      `SELECT version FROM staples WHERE owner_id = 'owner-a'`,
    );
    expect(versions.rows).toEqual([{ version: 1 }]);
  });

  it("persists the catalog rules and keeps a customized quantity on a later setup save (#355)", async () => {
    const toothbrush = {
      semanticId: "toothbrush",
      name: "Toothbrush",
      category: "Bathroom",
      qty: 1,
      cadence: "per trip" as const,
      packLast: true,
      groupId: "toiletry-bag",
    };
    const underwear = {
      semanticId: "underwear",
      name: "Underwear",
      category: "Clothing",
      qty: 1,
      cadence: "per day" as const,
      packLast: false,
    };
    const first = data(
      await service.saveStaplesSetup(context(), { baseline: [], staples: [toothbrush, underwear] }),
    );
    expect(first.staples).toEqual([
      expect.objectContaining({
        id: "toothbrush",
        qty: 1,
        cadence: "per trip",
        packLast: true,
        groupId: "toiletry-bag",
      }),
      expect.objectContaining({ id: "underwear", qty: 1, cadence: "per day" }),
    ]);

    const second = data(
      await service.saveStaplesSetup(context(), {
        baseline: first.staples.map((entry) => ({
          semanticId: entry.id,
          revision: entry.revision!,
        })),
        staples: [
          toothbrush,
          { ...underwear, qty: 3 },
          {
            semanticId: "socks",
            name: "Socks",
            category: "Clothing",
            qty: 1,
            cadence: "per day" as const,
            packLast: false,
          },
        ],
      }),
    );
    const byId = Object.fromEntries(second.staples.map((entry) => [entry.id, entry]));
    expect(byId.underwear).toMatchObject({ qty: 3, cadence: "per day" });
    expect(byId.toothbrush).toMatchObject({ qty: 1, cadence: "per trip", packLast: true });
    expect(byId.socks).toMatchObject({ qty: 1, cadence: "per day" });
  });

  it("rolls setup state and list back together when the list write fails", async () => {
    data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    const reviewed = data(await service.getStaplesSetup(context()));
    const baseline = reviewed.staples.map((entry) => ({
      semanticId: entry.id,
      revision: entry.revision!,
    }));
    failStaples = true;
    expect(
      errorOf(await service.saveStaplesSetup(context(), { baseline, staples: [] })),
    ).toMatchObject({
      code: "INTERNAL",
    });
    failStaples = false;
    expect(data(await service.getStaplesSetup(context()))).toMatchObject({
      state: "incomplete",
      staples: [expect.objectContaining({ id: "scarf" })],
    });
  });

  it("skip and reminder dismissal are independent and do not change an existing list", async () => {
    data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    expect(data(await service.skipStaplesSetup(context()))).toMatchObject({
      state: "skipped",
      reminderDismissed: false,
      staples: [expect.objectContaining({ id: "scarf" })],
    });
    expect(data(await service.dismissStaplesReminder(context()))).toMatchObject({
      state: "skipped",
      reminderDismissed: true,
      staples: [expect.objectContaining({ id: "scarf" })],
    });
  });

  it("does not regress a completed setup when a stale Skip request arrives", async () => {
    data(
      await service.saveStaplesSetup(context(), {
        baseline: [],
        staples: [
          {
            semanticId: "scarf",
            name: "Scarf",
            category: "Accessories",
            qty: 1,
            cadence: "per trip",
            packLast: false,
          },
        ],
      }),
    );

    expect(data(await service.skipStaplesSetup(context()))).toMatchObject({
      state: "completed",
      reminderDismissed: false,
      staples: [expect.objectContaining({ id: "scarf" })],
    });
    expect(data(await service.getStaplesSetup(context()))).toMatchObject({
      state: "completed",
      staples: [expect.objectContaining({ id: "scarf" })],
    });
  });

  it("keeps setup state and selected staples owner-scoped", async () => {
    data(
      await service.saveStaplesSetup(context(), {
        baseline: [],
        staples: [
          {
            semanticId: "underwear",
            name: "Underwear",
            category: "Clothing",
            qty: 1,
            cadence: "per day",
            packLast: false,
          },
        ],
      }),
    );
    as(OTHER_OWNER);
    expect(data(await service.getStaplesSetup(context()))).toEqual({
      state: "incomplete",
      reminderDismissed: false,
      staples: [],
    });
    data(await service.skipStaplesSetup(context()));
    as(OWNER);
    expect(data(await service.getStaplesSetup(context()))).toMatchObject({
      state: "completed",
      staples: [expect.objectContaining({ id: "underwear" })],
    });
  });

  it("removes a future staple idempotently without changing an existing trip snapshot", async () => {
    data(
      await writeFixtureStaple(context(), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    const trip = await seedTrip(db(), OWNER.userId, {
      items: [
        { id: "scarf", name: "Scarf", category: "Accessories", qty: 1, packed: 1, section: "main" },
      ],
    });
    expect(data(await removeFixtureStaple(context(), { semanticId: "scarf" }))).toEqual([]);
    expect(data(await removeFixtureStaple(context(), { semanticId: "scarf" }))).toEqual([]);
    expect(await loadTrip(db(), OWNER.userId, trip.id)).toMatchObject({
      items: [expect.objectContaining({ id: "scarf", packed: 1 })],
    });
  });
});

describe("trip lifecycle", () => {
  const countTrips = async () =>
    Number(
      (await ctx.client.query<{ n: string }>('SELECT count(*)::text AS n FROM "trips"')).rows[0].n,
    );

  describe("createTrip", () => {
    const input = { location: LOCATION, start: "2030-03-15", end: "2030-03-20", config: CONFIG };

    it("creates a fresh trip from the owner's staples, with a forecast label from the injected clock", async () => {
      const trip = data(await service.createTrip(context(), input));
      expect(trip).toMatchObject({
        destination: "Exampleville",
        locationId: "sample-b",
        locationLabel: LOCATION.label,
        start: "2030-03-15",
        end: "2030-03-20",
        days: 6,
        dailyDays: 5,
        ready: false,
        toiletryBagPacked: false,
        archived: false,
        copiedFrom: null,
        deletedAt: null,
        weather: { status: "pending", label: "Close forecast" },
      });
      expect(trip.items.every((entry) => entry.packed === 0)).toBe(true);
      expect(trip.items.length).toBeGreaterThan(10);
      expect(data(await service.getTrip(context(), { tripId: trip.id }))).toEqual(trip);
      expect(data(await service.listTrips(context())).map((entry) => entry.id)).toEqual([trip.id]);
    });

    it("persists the preferences it was given and builds the list from them (#202: Nice outfits off means no nice attire)", async () => {
      const config = {
        ...CONFIG,
        laundry: false,
        niceAttire: false,
        occasionCount: 2,
        reuseNice: true,
      };
      const trip = data(
        await service.createTrip(context(), {
          ...input,
          start: "2030-03-15",
          end: "2030-03-18",
          config,
        }),
      );
      expect(trip.days).toBe(4);
      expect(trip.config).toMatchObject({ laundry: false, niceAttire: false });
      expect(item(trip, "nice-top")).toBeUndefined();
      expect(item(trip, "nice-shoes")).toBeUndefined();
      expect(item(trip, "tops")?.qty).toBe(3);
      const reloaded = data(await service.getTrip(context(), { tripId: trip.id }));
      expect(reloaded.config).toMatchObject({ laundry: false, niceAttire: false });
      expect(item(reloaded, "nice-top")).toBeUndefined();
      expect(item(reloaded, "tops")?.qty).toBe(3);
    });

    it("explicit fixed Staples apply once even when the matching trip option is off", async () => {
      const own = data(await service.listStaplesForOwner(context()));
      const remembered = [
        { id: "nice-top", name: "Nice-attire top", category: "Nice attire", qty: 1 },
        { id: "nice-shoes", name: "Dress shoes", category: "Nice attire", qty: 1 },
        { id: "nice-makeup", name: "Makeup", category: "Bathroom", qty: 1 },
      ].map((entry) => ({ ...entry, cadence: "per trip" as const, packLast: false }));
      await stapleStore.saveStaples(db(), OWNER.userId, [...own, ...remembered]);

      const off = data(
        await service.createTrip(context(), { ...input, config: { ...CONFIG, niceAttire: false } }),
      );
      expect(item(off, "nice-top")).toMatchObject({ qty: 1, stapleCadence: "per trip" });
      expect(item(off, "nice-shoes")).toMatchObject({ qty: 1, stapleCadence: "per trip" });
      expect(item(off, "nice-makeup")).toMatchObject({ name: "Makeup", qty: 1 });

      const on = data(
        await service.createTrip(context(), { ...input, config: { ...CONFIG, niceAttire: true } }),
      );
      for (const id of ["nice-top", "nice-shoes", "nice-makeup"])
        expect(item(on, id)).toBeDefined();
    });

    it("uses a seasonal label for a trip further out", async () => {
      const trip = data(
        await service.createTrip(context(), { ...input, start: "2030-09-01", end: "2030-09-04" }),
      );
      expect(trip.weather.label).toBe("Seasonal outlook");
    });

    it("builds the trip from the owner's current staples", async () => {
      data(
        await writeFixtureStaple(context(), {
          semanticId: "scarf",
          name: "Scarf",
          category: "Accessories",
          qty: 2,
          cadence: "per trip",
          packLast: false,
        }),
      );
      const trip = data(await service.createTrip(context(), input));
      expect(item(trip, "scarf")).toMatchObject({ name: "Scarf", qty: 2, category: "Accessories" });
    });

    it("adjusts a return before departure to departure", async () => {
      const trip = data(
        await service.createTrip(context(), { ...input, start: "2030-04-05", end: "2030-04-01" }),
      );
      expect(trip).toMatchObject({ start: "2030-04-05", end: "2030-04-05", days: 1 });
    });

    it.each([
      ["a malformed start", { start: "soon" }, ["start"]],
      ["an impossible date", { start: "2030-02-30", end: "2030-03-02" }, ["start", "end"]],
      ["a missing location id", { location: { ...LOCATION, id: "" } }, ["location.id"]],
    ])("rejects %s", async (_name, override, fields) => {
      const error = errorOf(await service.createTrip(context(), { ...input, ...override }));
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
      expect(error?.fields).toEqual(fields);
      expect(await countTrips()).toBe(0);
    });
  });

  describe("trip themes (#48)", () => {
    const input = { location: LOCATION, start: "2030-03-15", end: "2030-03-20", config: CONFIG };

    it("a new trip is Travel unless a theme is given, and a given theme is stored", async () => {
      expect(data(await service.createTrip(context(), input)).theme).toBe("travel");
      const beach = data(await service.createTrip(context(), { ...input, theme: "beach" }));
      expect(beach.theme).toBe("beach");
      expect(data(await service.getTrip(context(), { tripId: beach.id })).theme).toBe("beach");
    });

    it.each(["volcano", "", "Beach", "BEACH", null, 3, {}])(
      "createTrip refuses the theme %j and creates nothing",
      async (theme) => {
        expect(errorOf(await service.createTrip(context(), { ...input, theme }))?.code).toBe(
          "INVALID_INPUT",
        );
        expect(await countTrips()).toBe(0);
      },
    );

    it("a copy keeps the source's preferences unless the draft sends its own, and then stores those (#202)", async () => {
      const source = await packedTrip();
      expect(source.config.niceAttire).toBe(true);
      const base = {
        sourceId: source.id,
        location: LOCATION,
        start: "2030-07-01",
        end: "2030-07-04",
      };
      const kept = data(await service.copyTrip(context(), base));
      expect(kept.config.niceAttire).toBe(true);
      expect(item(kept, "nice-top")).toBeDefined();

      const off = data(
        await service.copyTrip(context(), {
          ...base,
          config: { ...source.config, niceAttire: false },
        }),
      );
      expect(off.config.niceAttire).toBe(false);
      expect(item(off, "nice-top")).toBeUndefined();
      const reloaded = data(await service.getTrip(context(), { tripId: off.id }));
      expect(reloaded.config.niceAttire).toBe(false);
      expect(item(reloaded, "nice-top")).toBeUndefined();
    });

    it("a copy starts from the source's theme, unless the draft chose another", async () => {
      const source = await packedTrip({ theme: "outdoors" });
      const same = data(
        await service.copyTrip(context(), {
          sourceId: source.id,
          location: LOCATION,
          start: "2030-07-01",
          end: "2030-07-04",
        }),
      );
      expect(same.theme).toBe("outdoors");
      const other = data(
        await service.copyTrip(context(), {
          sourceId: source.id,
          location: LOCATION,
          start: "2030-07-01",
          end: "2030-07-04",
          theme: "theme_park",
        }),
      );
      expect(other.theme).toBe("theme_park");
      expect(
        errorOf(
          await service.copyTrip(context(), {
            sourceId: source.id,
            location: LOCATION,
            start: "2030-07-01",
            end: "2030-07-04",
            theme: "volcano",
          }),
        )?.code,
      ).toBe("INVALID_INPUT");
    });

    it("setTripTheme changes only the theme, validated server-side, for the owner's own trip", async () => {
      const trip = await packedTrip({});
      const changed = data(
        await service.setTripTheme(context(), { tripId: trip.id, theme: "home" }),
      ).trip;
      expect(changed.theme).toBe("home");
      expect({ ...changed, theme: trip.theme }).toMatchObject({
        id: trip.id,
        destination: trip.destination,
        ready: trip.ready,
        start: trip.start,
      });
      expect(changed.items.map((entry) => [entry.id, entry.packed])).toEqual(
        trip.items.map((entry) => [entry.id, entry.packed]),
      );
      for (const theme of ["volcano", "", null, undefined])
        expect(
          errorOf(await service.setTripTheme(context(), { tripId: trip.id, theme }))?.code,
        ).toBe("INVALID_INPUT");
      expect(data(await service.getTrip(context(), { tripId: trip.id })).theme).toBe("home");
    });
  });

  describe("copyTrip", () => {
    it("copies preferences only: every check, bag, Ready, weather and suggestion state starts clear; the source is untouched", async () => {
      const source = await packedTrip({
        ready: true,
        archived: true,
        weather: { status: "accepted", label: "Close forecast", suggestion: "Compact umbrella" },
        suppressedSuggestions: { "nice-shoes": true },
        suggestionMemory: {
          "nice-top": {
            id: "nice-top",
            name: "Remembered",
            category: "Nice attire",
            qty: 3,
            packed: 2,
            section: "main",
          },
        },
      });
      const before = JSON.stringify(await loadTrip(db(), OWNER.userId, source.id));
      const copy = data(
        await service.copyTrip(context(), {
          sourceId: source.id,
          location: LOCATION,
          start: "2030-07-01",
          end: "2030-07-04",
        }),
      );

      expect(copy.id).not.toBe(source.id);
      expect(copy).toMatchObject({
        copiedFrom: source.id,
        destination: "Exampleville",
        ready: false,
        toiletryBagPacked: false,
        archived: false,
        days: 4,
        weather: { status: "pending" },
      });
      expect(copy.config).toEqual(source.config);
      expect(copy.items.every((entry) => entry.packed === 0)).toBe(true);
      expect(copy.items.some((entry) => entry.userEdited)).toBe(false);
      expect(copy.suggestionMemory).toEqual({});
      expect(copy.suppressedSuggestions).toEqual({});
      expect(item(copy, "weather-umbrella")).toBeUndefined();
      expect(JSON.stringify(await loadTrip(db(), OWNER.userId, source.id))).toBe(before);
      expect(await countTrips()).toBe(2);
    });

    it("refuses another owner's trip as a source and creates nothing (copied_from can never cross owners)", async () => {
      const theirs = await seedTrip(db(), OTHER_OWNER.userId);
      const result = await service.copyTrip(context(), {
        sourceId: theirs.id,
        location: LOCATION,
        start: "2030-07-01",
        end: "2030-07-04",
      });
      expect(errorOf(result)?.code).toBe("NOT_FOUND");
      expect(await countTrips()).toBe(1);
      expect(
        (await ctx.client.query('SELECT 1 FROM "trips" WHERE copied_from IS NOT NULL')).rows,
      ).toEqual([]);
    });

    it("refuses a missing source, a removed source, and invalid input", async () => {
      expect(
        errorOf(
          await service.copyTrip(context(), {
            sourceId: newUuid(),
            location: LOCATION,
            start: "2030-07-01",
            end: "2030-07-04",
          }),
        )?.code,
      ).toBe("NOT_FOUND");
      const source = await seedTrip(db(), OWNER.userId);
      data(await service.removeTrip(context(), { tripId: source.id }));
      expect(
        errorOf(
          await service.copyTrip(context(), {
            sourceId: source.id,
            location: LOCATION,
            start: "2030-07-01",
            end: "2030-07-04",
          }),
        )?.code,
      ).toBe("NOT_FOUND");
      const live = await seedTrip(db(), OWNER.userId);
      expect(
        errorOf(
          await service.copyTrip(context(), {
            sourceId: live.id,
            location: LOCATION,
            start: "nope",
            end: "2030-07-04",
          }),
        )?.code,
      ).toBe("INVALID_INPUT");
    });
  });

  describe("archive and restore", () => {
    it("sets and clears the flag without touching Ready or progress", async () => {
      const trip = await packedTrip({ ready: true });
      const archived = data(await service.archiveTrip(context(), { tripId: trip.id }));
      expect(archived).toMatchObject({ archived: true, ready: true });
      expect(archived.items.every((entry) => entry.packed === entry.qty)).toBe(true);
      expect(data(await service.listTrips(context())).map((entry) => entry.id)).toEqual([trip.id]);
      expect(data(await service.archiveTrip(context(), { tripId: trip.id })).archived).toBe(true);
      expect(data(await service.restoreArchivedTrip(context(), { tripId: trip.id })).archived).toBe(
        false,
      );
      expect((await loadTrip(db(), OWNER.userId, trip.id))?.archived).toBe(false);
    });

    it("archive and restore only reach live trips", async () => {
      const trip = await seedTrip(db(), OWNER.userId);
      data(await service.removeTrip(context(), { tripId: trip.id }));
      expect(errorOf(await service.archiveTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
      expect(errorOf(await service.restoreArchivedTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
    });
  });

  describe("remove and undo", () => {
    it("removes to Recently deleted with the clock's time, hides the trip everywhere else, and undo restores it exactly", async () => {
      const trip = await seedTrip(db(), OWNER.userId);
      // Removing and restoring is a save, so it moves updatedAt; everything else must come back exactly.
      const comparable = (value: unknown) =>
        JSON.stringify({ ...(value as object), deletedAt: null, updatedAt: null });
      const before = comparable(await loadTrip(db(), OWNER.userId, trip.id));

      expect(data(await service.removeTrip(context(), { tripId: trip.id }))).toEqual({
        tripId: trip.id,
      });
      expect(data(await service.listTrips(context()))).toEqual([]);
      expect(errorOf(await service.getTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
      const deleted = data(await service.listRecentlyDeletedTrips(context()));
      expect(deleted.map((entry) => entry.id)).toEqual([trip.id]);
      expect(deleted[0].deletedAt).toEqual(NOW);

      expect(
        errorOf(await service.togglePackedItem(context(), { tripId: trip.id, itemId: "tops" }))
          ?.code,
      ).toBe("NOT_FOUND");
      expect(errorOf(await service.removeTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );

      const restored = data(await service.undoRemoveTrip(context(), { tripId: trip.id }));
      expect(comparable(restored)).toBe(before);
      expect(restored.deletedAt).toBeNull();
      expect(data(await service.listRecentlyDeletedTrips(context()))).toEqual([]);
      expect(errorOf(await service.undoRemoveTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
    });

    it("undo of a trip that was never removed is NOT_FOUND", async () => {
      const trip = await seedTrip(db(), OWNER.userId);
      expect(errorOf(await service.undoRemoveTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
    });

    it("another owner can neither see, undo, nor purge-by-undo a deleted trip", async () => {
      const trip = await seedTrip(db(), OWNER.userId);
      data(await service.removeTrip(context(), { tripId: trip.id }));
      as(OTHER_OWNER);
      expect(data(await service.listRecentlyDeletedTrips(context()))).toEqual([]);
      expect(errorOf(await service.undoRemoveTrip(context(), { tripId: trip.id }))?.code).toBe(
        "NOT_FOUND",
      );
      as(OWNER);
      expect(
        data(await service.listRecentlyDeletedTrips(context())).map((entry) => entry.id),
      ).toEqual([trip.id]);
    });
  });
});

describe("places are resolved server-side from their id (#47)", () => {
  const countRows = async (table: "trips" | "staples") =>
    Number(
      (await ctx.client.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${table}"`)).rows[0]
        .n,
    );
  const countTrips = () => countRows("trips");
  const input = { location: LOCATION, start: "2030-03-15", end: "2030-03-20", config: CONFIG };
  const LONDON = {
    id: "open-meteo-2643743",
    city: "London",
    region: "England",
    country: "United Kingdom",
    countryCode: "GB",
    label: "London, England, United Kingdom",
    provider: "open-meteo",
    providerPlaceId: "2643743",
    latitude: 51.50853,
    longitude: -0.12574,
    timezone: "Europe/London",
  };
  const withResolver = (resolve: (id: string) => Promise<unknown>) =>
    ({ ...makeContext(db(), fake), resolveLocation: resolve }) as ReturnType<typeof makeContext>;

  it("trusts only the id: a forged city, label, provider and coordinates never reach storage", async () => {
    const forged = {
      ...LOCATION,
      city: "Forged City",
      label: "Forged, Nowhere",
      provider: "evil",
      providerPlaceId: "9",
      latitude: 1.2345,
      longitude: 2.3456,
      timezone: "Mars/Base",
    };
    const trip = data(await service.createTrip(context(), { ...input, location: forged }));
    expect(trip.destination).toBe("Exampleville");
    expect(trip.locationLabel).toBe(LOCATION.label);
    expect(trip.place).toEqual({
      provider: null,
      placeId: null,
      region: "Sample Region",
      country: "Sampleland",
      countryCode: "SL",
      latitude: null,
      longitude: null,
      timezone: null,
    });
  });

  it("needs nothing but the id", async () => {
    const trip = data(
      await service.createTrip(context(), { ...input, location: { id: LOCATION.id } }),
    );
    expect(trip.destination).toBe("Exampleville");
  });

  it("stores a provider place with coordinates rounded to 2 decimals, and reads it back", async () => {
    const created = data(
      await service.createTrip(
        withResolver(async () => LONDON),
        { ...input, location: { id: LONDON.id } },
      ),
    );
    const expected = {
      provider: "open-meteo",
      placeId: "2643743",
      region: "England",
      country: "United Kingdom",
      countryCode: "GB",
      latitude: 51.51,
      longitude: -0.13,
      timezone: "Europe/London",
    };
    expect(created.place).toEqual(expected);
    expect(created.locationId).toBe(LONDON.id);
    expect(data(await service.getTrip(context(), { tripId: created.id })).place).toEqual(expected);
    expect(data(await service.listTrips(context()))[0].place).toEqual(expected);
  });

  it("re-rounds coordinates itself, whatever precision a resolver returns", async () => {
    const precise = { ...LONDON, latitude: 51.508539123, longitude: -0.125741987 };
    const trip = data(
      await service.createTrip(
        withResolver(async () => precise),
        { ...input, location: { id: LONDON.id } },
      ),
    );
    expect([trip.place?.latitude, trip.place?.longitude]).toEqual([51.51, -0.13]);
  });

  it("drops coordinates and timezone that did not come from a provider", async () => {
    const stray = { ...LOCATION, latitude: 10, longitude: 20, timezone: "Europe/Paris" };
    const trip = data(
      await service.createTrip(
        withResolver(async () => stray),
        { ...input, location: { id: LOCATION.id } },
      ),
    );
    expect(trip.place).toMatchObject({
      provider: null,
      latitude: null,
      longitude: null,
      timezone: null,
    });
  });

  it("stores a provider place that has no coordinates or timezone", async () => {
    const bare = { ...LONDON, latitude: undefined, longitude: undefined, timezone: undefined };
    const trip = data(
      await service.createTrip(
        withResolver(async () => bare),
        { ...input, location: { id: LONDON.id } },
      ),
    );
    expect(trip.place).toMatchObject({
      provider: "open-meteo",
      latitude: null,
      longitude: null,
      timezone: null,
    });
  });

  it("stores a missing region as null, not as an empty string", async () => {
    const noRegion = { ...LOCATION, region: "" };
    const trip = data(
      await service.createTrip(
        withResolver(async () => noRegion),
        { ...input, location: { id: LOCATION.id } },
      ),
    );
    expect(trip.place?.region).toBeNull();
  });

  it("refuses an id nobody recognizes with INVALID_INPUT on location, and stores nothing", async () => {
    const error = errorOf(
      await service.createTrip(context(), { ...input, location: { id: "nowhere" } }),
    );
    expect(error).toMatchObject({ code: "INVALID_INPUT", fields: ["location"] });
    expect(await countTrips()).toBe(0);
  });

  it("refuses a resolved place outside the stored bounds", async () => {
    const huge = { ...LOCATION, city: "x".repeat(81) };
    const error = errorOf(
      await service.createTrip(
        withResolver(async () => huge),
        { ...input, location: { id: LOCATION.id } },
      ),
    );
    expect(error).toMatchObject({ code: "INVALID_INPUT", fields: ["location"] });
    expect(await countTrips()).toBe(0);
  });

  it("answers UNAVAILABLE, with nothing stored and no detail, when the lookup is down", async () => {
    const down = withResolver(async () => Promise.reject(new Error("provider secret for London")));
    const result = await service.createTrip(down, { ...input, location: { id: LONDON.id } });
    expect(errorOf(result)).toMatchObject({
      code: "UNAVAILABLE",
      message: "That isn't available right now. Try again.",
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(await countTrips()).toBe(0);
  });

  it("resolves before writing anything, so a failed lookup leaves the owner no trace (not even default staples)", async () => {
    await service.createTrip(
      withResolver(async () => Promise.reject(new Error("down"))),
      { ...input, location: { id: LONDON.id } },
    );
    expect(await countTrips()).toBe(0);
  });

  it("asks the resolver for exactly the id the browser sent", async () => {
    const ids: string[] = [];
    await service.createTrip(
      withResolver(async (id) => (ids.push(id), LOCATION)),
      { ...input, location: { id: LOCATION.id } },
    );
    expect(ids).toEqual([LOCATION.id]);
  });

  it("copyTrip resolves the same way: forged fields ignored, unknown id refused, lookup down is UNAVAILABLE, source untouched", async () => {
    const source = await packedTrip({});
    const copyInput = {
      sourceId: source.id,
      location: { id: LONDON.id },
      start: "2030-05-01",
      end: "2030-05-04",
    };
    const copy = data(
      await service.copyTrip(
        withResolver(async () => LONDON),
        { ...copyInput, location: { ...LONDON, city: "Forged" } },
      ),
    );
    expect(copy.destination).toBe("London");
    expect(copy.place).toMatchObject({ provider: "open-meteo", latitude: 51.51 });
    expect(copy.copiedFrom).toBe(source.id);
    expect(
      errorOf(await service.copyTrip(context(), { ...copyInput, location: { id: "nowhere" } })),
    ).toMatchObject({ code: "INVALID_INPUT", fields: ["location"] });
    expect(
      errorOf(
        await service.copyTrip(
          withResolver(async () => Promise.reject(new Error("x"))),
          copyInput,
        ),
      ),
    ).toMatchObject({ code: "UNAVAILABLE" });
    expect(data(await service.getTrip(context(), { tripId: source.id })).id).toBe(source.id);
  });

  it("with no resolver configured only the curated list resolves, and provider ids never do", async () => {
    const plain = makeContext(db(), fake);
    const san = data(
      await service.createTrip(plain, { ...input, location: { id: "us-ca-san-diego" } }),
    );
    expect(san).toMatchObject({ destination: "San Diego", locationId: "us-ca-san-diego" });
    expect(san.place).toEqual({
      provider: null,
      placeId: null,
      region: "California",
      country: "United States",
      countryCode: "US",
      latitude: null,
      longitude: null,
      timezone: null,
    });
    expect(
      errorOf(
        await service.createTrip(plain, { ...input, location: { id: "open-meteo-2643743" } }),
      ),
    ).toMatchObject({ code: "INVALID_INPUT", fields: ["location"] });
  });

  it("keeps the place through later edits", async () => {
    const created = data(
      await service.createTrip(
        withResolver(async () => LONDON),
        { ...input, location: { id: LONDON.id } },
      ),
    );
    const itemId = created.items[0].id;
    const edited = data(await service.togglePackedItem(context(), { tripId: created.id, itemId }));
    expect(edited.trip.place).toEqual(created.place);
    expect(data(await service.getTrip(context(), { tripId: created.id })).place).toEqual(
      created.place,
    );
  });
});

describe("staples are per-owner even when owners share the same default ids", () => {
  const stapleRow = async (owner: string, id: string) =>
    (
      await ctx.client.query<{ qty: number; version: number }>(
        "SELECT qty, version FROM staples WHERE owner_id = $1 AND semantic_id = $2",
        [owner, id],
      )
    ).rows[0];
  const upsertSocks = (qty: number) =>
    writeFixtureStaple(context(), {
      semanticId: "socks",
      name: "Socks",
      category: "Clothing",
      qty,
      cadence: "per day",
      packLast: false,
    });

  it.each([
    ["A seeded first", [OWNER, OTHER_OWNER]],
    ["B seeded first", [OTHER_OWNER, OWNER]],
  ])(
    "each owner's edit persists, bumps only their version, and leaves the other alone (%s)",
    async (_name, order) => {
      for (const user of order) {
        as(user);
        data(await service.listStaplesForOwner(context()));
        data(await upsertSocks(1));
      }
      as(OWNER);
      data(await upsertSocks(3));
      expect(await stapleRow(OWNER.userId, "socks")).toEqual({ qty: 3, version: 2 });
      expect(await stapleRow(OTHER_OWNER.userId, "socks")).toEqual({ qty: 1, version: 1 });

      as(OTHER_OWNER);
      data(await upsertSocks(5));
      expect(await stapleRow(OTHER_OWNER.userId, "socks")).toEqual({ qty: 5, version: 2 });
      expect(await stapleRow(OWNER.userId, "socks")).toEqual({ qty: 3, version: 2 });
    },
  );

  it("an item edit that remembers a change reaches only the editing owner's staple", async () => {
    for (const user of [OWNER, OTHER_OWNER]) {
      as(user);
      data(await service.listStaplesForOwner(context()));
    }
    as(OWNER);
    const trip = await seedTrip(db(), OWNER.userId);
    data(
      await service.editTripItem(context(), {
        tripId: trip.id,
        itemId: "last-laptop",
        name: "Work laptop",
        qty: 1,
        timing: "main",
        scope: "remember",
        expected: null,
      }),
    );
    const names = (
      await ctx.client.query<{ owner_id: string; name: string }>(
        "SELECT owner_id, name FROM staples WHERE semantic_id = 'last-laptop' ORDER BY owner_id",
      )
    ).rows;
    expect(names).toEqual([{ owner_id: OWNER.userId, name: "Work laptop" }]);
  });
});

describe("archive and restore never touch a removed trip", () => {
  const archivedFlag = async (tripId: string) =>
    (
      await ctx.client.query<{ archived: boolean }>("SELECT archived FROM trips WHERE id = $1", [
        tripId,
      ])
    ).rows[0].archived;

  it("archiving a removed trip is NOT_FOUND and the flag stays false", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.removeTrip(context(), { tripId: trip.id }));
    expect(errorOf(await service.archiveTrip(context(), { tripId: trip.id }))?.code).toBe(
      "NOT_FOUND",
    );
    expect(await archivedFlag(trip.id)).toBe(false);
  });

  it("restoring a removed, archived trip is NOT_FOUND and the flag stays true", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.archiveTrip(context(), { tripId: trip.id }));
    data(await service.removeTrip(context(), { tripId: trip.id }));
    expect(errorOf(await service.restoreArchivedTrip(context(), { tripId: trip.id }))?.code).toBe(
      "NOT_FOUND",
    );
    expect(await archivedFlag(trip.id)).toBe(true);
  });
});

describe("input bounds are enforced exactly at the limit", () => {
  const tripId = "00000000-0000-4000-8000-000000000001";
  const edit = (over: Record<string, unknown>) =>
    service.editTripItem(context(), {
      tripId,
      itemId: "tops",
      name: "x",
      qty: 1,
      timing: "main",
      scope: "this-trip",
      ...over,
    });

  it.each([
    ["item qty", (n: number) => edit({ qty: n }), 999, 1000, "qty"],
    ["item qty (lower bound)", (n: number) => edit({ qty: n }), 1, 0, "qty"],
    ["item name length", (n: number) => edit({ name: "n".repeat(n) }), 120, 121, "name"],
    ["itemId length", (n: number) => edit({ itemId: "i".repeat(n) }), 100, 101, "itemId"],
    [
      "packed",
      (n: number) => service.setPackedItem(context(), { tripId, itemId: "tops", packed: n }),
      999,
      1000,
      "packed",
    ],
    [
      "added Bathroom item qty",
      (n: number) =>
        service.addToiletryItemToTrip(context(), {
          intentId: crypto.randomUUID(),
          tripId,
          name: "x",
          qty: n,
          packLast: false,
          scope: "this-trip",
        }),
      999,
      1000,
      "qty",
    ],
    [
      "added Bathroom item name length",
      (n: number) =>
        service.addToiletryItemToTrip(context(), {
          intentId: crypto.randomUUID(),
          tripId,
          name: "n".repeat(n),
          qty: 1,
          packLast: false,
          scope: "this-trip",
        }),
      120,
      121,
      "name",
    ],
    [
      "staple qty",
      (n: number) =>
        writeFixtureStaple(context(), {
          semanticId: "s",
          name: "x",
          category: "Tech",
          qty: n,
          cadence: "per trip",
          packLast: false,
        }),
      999,
      1000,
      "staple.qty",
    ],
    [
      "staple name length",
      (n: number) =>
        writeFixtureStaple(context(), {
          semanticId: "s",
          name: "n".repeat(n),
          category: "Tech",
          qty: 1,
          cadence: "per trip",
          packLast: false,
        }),
      120,
      121,
      "staple.name",
    ],
    [
      "staple semanticId length",
      (n: number) =>
        writeFixtureStaple(context(), {
          semanticId: "s".repeat(n),
          name: "x",
          category: "Tech",
          qty: 1,
          cadence: "per trip",
          packLast: false,
        }),
      100,
      101,
      "staple.semanticId",
    ],
  ])(
    "%s: the limit is accepted, one past it is INVALID_INPUT",
    async (_name, call, atLimit, past, field) => {
      // At the limit validation passes (whatever happens next, it is not INVALID_INPUT); one past is refused up front.
      const accepted = await call(atLimit);
      expect(accepted.ok || errorOf(accepted)?.code !== "INVALID_INPUT").toBe(true);
      const refused = await call(past);
      expect(errorOf(refused)).toMatchObject({ code: "INVALID_INPUT" });
      expect(errorOf(refused)?.fields).toEqual([field]);
    },
  );
});

describe("concurrent staple upserts are serialized (no silently dropped staple)", () => {
  const upsert = (semanticId: string, name: string, over: Record<string, unknown> = {}) =>
    service.upsertStapleChecked(context(), {
      staple: {
        semanticId,
        name,
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
        ...over,
      },
      expected: null,
    });
  const staplesOf = async (owner: string) =>
    (
      await ctx.client.query<{ semantic_id: string }>(
        "SELECT semantic_id FROM staples WHERE owner_id = $1 ORDER BY semantic_id",
        [owner],
      )
    ).rows.map((row) => row.semantic_id);

  it("two concurrent upserts of different staples both survive", async () => {
    const results = await Promise.all([upsert("scarf", "Scarf"), upsert("hat", "Hat")]);
    expect(results.every((result) => result.ok)).toBe(true);
    const ids = await staplesOf(OWNER.userId);
    expect(ids).toEqual(expect.arrayContaining(["scarf", "hat"]));
    expect(ids).toHaveLength(2);
  });

  it("concurrent upserts of the same staple end on one of the two values, with the rest intact", async () => {
    const results = await Promise.all([
      upsert("scarf", "Wool scarf"),
      upsert("scarf", "Silk scarf"),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "STALE" }) }),
    ]);
    const rows = (
      await ctx.client.query<{ name: string }>(
        "SELECT name FROM staples WHERE owner_id = $1 AND semantic_id = 'scarf'",
        [OWNER.userId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(["Wool scarf", "Silk scarf"]).toContain(rows[0].name);
    expect(await staplesOf(OWNER.userId)).toHaveLength(1);
  });

  it("reads the owner's staples FOR UPDATE inside the transaction, before it writes any", async () => {
    const statements: string[] = [];
    const logged = drizzle(ctx.client, {
      schema,
      logger: { logQuery: (query: string) => void statements.push(query) },
    }) as unknown as Db;
    data(
      await writeFixtureStaple(makeContext(logged, fake), {
        semanticId: "scarf",
        name: "Scarf",
        category: "Accessories",
        qty: 1,
        cadence: "per trip",
        packLast: false,
      }),
    );
    const lock = statements.findIndex(
      (sql) => /from "staples"/.test(sql) && /for update/i.test(sql),
    );
    // (drizzle's PGlite driver does not log BEGIN, so the transaction itself is not asserted here.)
    expect(lock).toBeGreaterThan(-1);
    // The write that replaces the staple set happens only after the lock was taken.
    const writesAfterLock = statements
      .slice(lock + 1)
      .filter((sql) => /^insert into "staples"/i.test(sql));
    expect(writesAfterLock.length).toBeGreaterThan(0);
  });
});

describe("concurrent edits to one trip are serialized (no lost updates)", () => {
  it("rapid double and triple '+' taps all count", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const tap = () => service.incrementPackedItem(context(), { tripId: trip.id, itemId: "tops" });
    const twice = await Promise.all([tap(), tap()]);
    expect(twice.every((result) => result.ok)).toBe(true);
    expect(item((await loadTrip(db(), OWNER.userId, trip.id))!, "tops")?.packed).toBe(2);

    await Promise.all([tap(), tap(), tap()]);
    // The fixture trip has 5 everyday tops now that Nice occasions no longer take everyday days away (#205); it was 4.
    expect(item((await loadTrip(db(), OWNER.userId, trip.id))!, "tops")?.packed).toBe(5);
  });

  it("mixed concurrent edits to different items on one trip all land", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    await Promise.all([
      service.incrementPackedItem(context(), { tripId: trip.id, itemId: "tops" }),
      service.incrementPackedItem(context(), { tripId: trip.id, itemId: "underwear" }),
      service.togglePackedItem(context(), { tripId: trip.id, itemId: "sunglasses" }),
    ]);
    const stored = (await loadTrip(db(), OWNER.userId, trip.id))!;
    expect(item(stored, "tops")?.packed).toBe(1);
    expect(item(stored, "underwear")?.packed).toBe(1);
    expect(item(stored, "sunglasses")?.packed).toBe(1);
  });

  it("every trip change locks the trip row, and the owner's staples, before it reads them", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const statements: string[] = [];
    const logged = drizzle(ctx.client, {
      schema,
      logger: { logQuery: (query: string) => void statements.push(query) },
    }) as unknown as Db;
    data(
      await service.incrementPackedItem(makeContext(logged, fake), {
        tripId: trip.id,
        itemId: "tops",
      }),
    );

    const lockTripAt = statements.findIndex(
      (sql) => /from "trips"/.test(sql) && /for update/i.test(sql),
    );
    const lockStaplesAt = statements.findIndex(
      (sql) => /from "staples"/.test(sql) && /for update/i.test(sql),
    );
    const firstTripReadAt = statements.findIndex((sql) => /from "trip_items"/.test(sql));
    expect(lockTripAt).toBeGreaterThan(-1);
    expect(lockStaplesAt).toBeGreaterThan(-1);
    expect(lockTripAt).toBeLessThan(firstTripReadAt);
    // The trip row is locked before the staples, always in that order (so two edits cannot deadlock each other).
    expect(lockTripAt).toBeLessThan(lockStaplesAt);
  });

  it("a trip that is removed, missing, or another owner's cannot be locked and gives NOT_FOUND", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.removeTrip(context(), { tripId: trip.id }));
    expect(
      errorOf(await service.incrementPackedItem(context(), { tripId: trip.id, itemId: "tops" }))
        ?.code,
    ).toBe("NOT_FOUND");
    expect(
      errorOf(await service.incrementPackedItem(context(), { tripId: newUuid(), itemId: "tops" }))
        ?.code,
    ).toBe("NOT_FOUND");
  });
});

describe("guards for states normal input cannot reach", () => {
  it("a save that finds the trip gone is NOT_FOUND and changes nothing", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    faults.saveTripFalse = true;
    expect(
      errorOf(await service.togglePackedItem(context(), { tripId: trip.id, itemId: "tops" }))?.code,
    ).toBe("NOT_FOUND");
    faults.saveTripFalse = false;
    expect(item((await loadTrip(db(), OWNER.userId, trip.id))!, "tops")?.packed).toBe(0);
  });

  it("a draft the domain refuses is INVALID_INPUT and nothing is stored", async () => {
    faults.domainRefusesDraft = true;
    const result = await service.createTrip(context(), {
      location: LOCATION,
      start: "2030-06-01",
      end: "2030-06-04",
      config: CONFIG,
    });
    expect(errorOf(result)).toMatchObject({
      code: "INVALID_INPUT",
      fields: ["location", "start", "end"],
    });
    expect((await ctx.client.query('SELECT 1 FROM "trips"')).rows).toEqual([]);
  });

  it("a trip that cannot be read back right after it was inserted is INTERNAL", async () => {
    faults.loadTripNull = true;
    const result = await service.createTrip(context(), {
      location: LOCATION,
      start: "2030-06-01",
      end: "2030-06-04",
      config: CONFIG,
    });
    expect(errorOf(result)).toMatchObject({ code: "INTERNAL", message: "Something went wrong" });
  });
});

describe("atomicity and failures", () => {
  it("a failing staples write rolls the trip change back too", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    data(await service.listStaplesForOwner(context()));
    failStaples = true;
    const result = await service.editTripItem(context(), {
      tripId: trip.id,
      itemId: "tops",
      name: "Renamed",
      qty: 3,
      timing: "main",
      scope: "remember",
      expected: null,
    });
    expect(errorOf(result)).toMatchObject({ code: "INTERNAL", message: "Something went wrong" });
    expect(JSON.stringify(result)).not.toContain("Sampleton");
    failStaples = false;
    const unchanged = item((await loadTrip(db(), OWNER.userId, trip.id))!, "tops");
    expect(unchanged?.name).toBe("Everyday tops");
    expect(unchanged).not.toHaveProperty("userEdited");
  });

  it("never logs trip dates, destinations, item names, or owner ids", async () => {
    const lines: string[] = [];
    setDataLogSink((line) => lines.push(line));
    const trip = await seedTrip(db(), OWNER.userId, { destination: "Sampleton" });
    await service.getTrip(context(), { tripId: newUuid() });
    await service.editTripItem(context(), {
      tripId: trip.id,
      itemId: "tops",
      name: "Private name",
      qty: 0,
      timing: "main",
      scope: "this-trip",
    });
    failStaples = true;
    await service.editTripItem(context(), {
      tripId: trip.id,
      itemId: "tops",
      name: "Private name",
      qty: 2,
      timing: "main",
      scope: "remember",
      expected: null,
    });
    as(null);
    await service.listTrips(context());
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.join("\n")).not.toMatch(/Sampleton|Private name|2030|owner-a|example\.test/);
  });
});

describe("reload durability", () => {
  it("what is written survives closing and reopening the database", async () => {
    const durable = await openDurableDb();
    try {
      const first = await durable.open();
      const durableContext = makeContext(first.db, fake);
      as(OWNER);
      await seedOwner(first.db, OWNER.userId);
      const trip = await seedTrip(first.db, OWNER.userId, { destination: "Durable" });
      data(await service.togglePackedItem(durableContext, { tripId: trip.id, itemId: "tops" }));
      data(
        await service.editTripItem(durableContext, {
          tripId: trip.id,
          itemId: "sunglasses",
          name: "Shades",
          qty: 2,
          timing: "packlast",
          scope: "remember",
          expected: null,
        }),
      );
      data(await service.acceptTripWeather(durableContext, { tripId: trip.id }));
      const written = JSON.stringify(
        data(await service.getTrip(durableContext, { tripId: trip.id })),
      );
      const stapleRows = (
        await first.client.query(
          'SELECT semantic_id, name, version FROM "staples" ORDER BY semantic_id',
        )
      ).rows;
      await first.client.close();

      const second = await durable.open();
      const reopenedContext = makeContext(second.db, fake);
      expect(
        JSON.stringify(data(await service.getTrip(reopenedContext, { tripId: trip.id }))),
      ).toBe(written);
      expect(
        (
          await second.client.query(
            'SELECT semantic_id, name, version FROM "staples" ORDER BY semantic_id',
          )
        ).rows,
      ).toEqual(stapleRows);
      await second.client.close();
    } finally {
      durable.cleanup();
    }
  });
});

// Keep the import used by the type of the mocked module.
void stapleStore;
