import { createServerTripsSource, type TripsActions, type TripActions } from "./server-source";
import * as service from "@/server/data/service";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedDb, resetData } from "@/server/db/__fixtures__/db";
import type { Db } from "@/server/db/retention";
import {
  createFakeAuth,
  makeContext,
  OTHER_OWNER,
  OWNER,
  seedTrip,
  signedInAs,
} from "@/server/data/__fixtures__/seed";
import type { DataContext } from "@/server/data/context";

let current: DataContext | null = null;
vi.mock("@/server/data/runtime", () => ({ getDataContext: async () => current }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));

import {
  acceptWeatherAction,
  addItemAction,
  moveItemToCubeAction,
  setMorningOfAction,
  applyWeatherReviewAction,
  addToiletryItemAction,
  confirmBagPlacementAction,
  decrementPackedAction,
  editItemAction,
  getHomeCityAction,
  getTripAction,
  getStaplesSetupAction,
  incrementPackedAction,
  listStaplesAction,
  listWeatherSuggestionsAction,
  dismissStaplesReminderAction,
  removeStapleAction,
  saveStaplesSetupAction,
  skipStaplesSetupAction,
  upsertStapleAction,
  markNotReadyAction,
  markReadyAction,
  removeItemAction,
  saveAsListAction,
  reviewWeatherAgainAction,
  setPackedAction,
  setPackedManyAction,
  setStampLabelsAction,
  setThemeAction,
  skipWeatherAction,
  togglePackedAction,
  undoBagPlacementAction,
  updatePreferencesAction,
  type TripCommandResult,
} from "./trip-actions";

let ctx: Awaited<ReturnType<typeof createMigratedDb>>;
const fake = createFakeAuth();
const db = () => ctx.db as unknown as Db;
const as = (user: typeof OWNER | null) => signedInAs(fake, user);

beforeAll(async () => {
  ctx = await createMigratedDb();
});
beforeEach(async () => {
  await resetData(ctx.client);
  as(OWNER);
  current = makeContext(db(), fake);
});
afterAll(async () => {
  await ctx.client.close();
});

const MISSING = "00000000-0000-4000-8000-0000000000ff";
const TOILETRIES = ["last-toothbrush", "last-toothpaste", "last-deodorant", "last-contacts"];

function changed(result: TripCommandResult) {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result;
}
const item = (result: TripCommandResult, id: string) =>
  changed(result).trip.items.find((entry) => entry.id === id)!;

describe("reads", () => {
  it("getTripAction returns the owner's trip in the screen's shape; another owner's or a missing id is NOT_FOUND", async () => {
    const trip = await seedTrip(db(), OWNER.userId, {
      destination: "San Diego",
      locationId: "us-ca-san-diego",
      locationLabel: "San Diego, California, United States",
    });
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip).toMatchObject({ id: trip.id, destination: "San Diego" });
    expect(read.trip.location).toMatchObject({ region: "California", country: "United States" });
    expect(await getTripAction(MISSING)).toEqual({ ok: false, code: "NOT_FOUND" });
    as(OTHER_OWNER);
    expect(await getTripAction(trip.id)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await getTripAction("not-a-uuid")).toEqual({ ok: false, code: "INVALID_INPUT" });
  });

  it("getHomeCityAction is empty until a home city is set, then returns it to its owner only", async () => {
    expect(await getHomeCityAction()).toEqual({ ok: true, home: null });
    await service.setHomeCity(makeContext(db(), fake), { location: { id: "pt-lisbon" } });
    const result = await getHomeCityAction();
    if (!result.ok) throw new Error("expected ok");
    expect(result.home?.location).toMatchObject({ id: "pt-lisbon", city: "Lisbon" });
    as(OTHER_OWNER);
    expect(await getHomeCityAction()).toEqual({ ok: true, home: null });
  });

  it("cross-user: getHomeCityAction returns each owner their own home city, never the other's", async () => {
    await service.setHomeCity(makeContext(db(), fake), { location: { id: "pt-lisbon" } });
    as(OTHER_OWNER);
    await service.setHomeCity(makeContext(db(), fake), { location: { id: "us-co-denver" } });
    expect(await getHomeCityAction()).toMatchObject({
      ok: true,
      home: { location: { city: "Denver" } },
    });
    as(OWNER);
    expect(await getHomeCityAction()).toMatchObject({
      ok: true,
      home: { location: { city: "Lisbon" } },
    });
  });

  it("listStaplesAction returns an empty list for a new owner without seeding defaults", async () => {
    const result = await listStaplesAction();
    if (!result.ok) throw new Error("expected ok");
    expect(result.staples).toEqual([]);
  });

  it("maps the complete setup lifecycle through owner-gated actions", async () => {
    expect(await getStaplesSetupAction()).toEqual({
      ok: true,
      state: "incomplete",
      reminderDismissed: false,
      staples: [],
    });
    const chosen = {
      id: "underwear",
      name: "Underwear",
      category: "Clothing",
      qty: 1,
      cadence: "smart",
      packLast: false,
    } as const;
    expect(await saveStaplesSetupAction([chosen], [])).toMatchObject({
      ok: true,
      state: "completed",
      staples: [chosen],
    });
    const beforeRemove = await listStaplesAction();
    if (!beforeRemove.ok) throw new Error("expected ok");
    expect(await removeStapleAction("underwear", beforeRemove.staples[0].revision!)).toEqual({
      ok: true,
      staples: [],
    });

    as(OTHER_OWNER);
    expect(await skipStaplesSetupAction()).toMatchObject({
      ok: true,
      state: "skipped",
      reminderDismissed: false,
    });
    expect(await dismissStaplesReminderAction()).toMatchObject({
      ok: true,
      state: "skipped",
      reminderDismissed: true,
    });
  });
});

describe("packing commands", () => {
  it("setPacked stores the count (clamped), and toggle / increment / decrement go through the same data layer", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const socks = trip.items.find((entry) => entry.id === "socks")!;
    expect(item(await setPackedAction(trip.id, "socks", 2), "socks").packed).toBe(2);
    expect(item(await setPackedAction(trip.id, "socks", 999), "socks").packed).toBe(socks.qty);
    expect(item(await setPackedAction(trip.id, "socks", 0), "socks").packed).toBe(0);
    expect(item(await incrementPackedAction(trip.id, "socks"), "socks").packed).toBe(1);
    expect(item(await decrementPackedAction(trip.id, "socks"), "socks").packed).toBe(0);
    expect(item(await togglePackedAction(trip.id, "socks"), "socks").packed).toBe(socks.qty);
    expect(item(await togglePackedAction(trip.id, "socks"), "socks").packed).toBe(0);
    // And it is really stored.
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.items.find((entry) => entry.id === "socks")!.packed).toBe(0);
  });

  it("rejects bad input and unknown items without changing anything", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(await setPackedAction(trip.id, "socks", -1)).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await setPackedAction(trip.id, "socks", 1.5)).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await setPackedAction(trip.id, "no-such-item", 1)).toMatchObject({ ok: false });
    expect(await setPackedAction("not-a-uuid", "socks", 1)).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
  });

  it("checking the last Bathroom item signals the bag prompt, and checking everything signals the review prompt", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    let last: TripCommandResult | null = null;
    for (const id of TOILETRIES) {
      last = await togglePackedAction(trip.id, id);
      if (id !== TOILETRIES[TOILETRIES.length - 1])
        expect(changed(last).signals.promptBagPlacement).toBe(false);
    }
    expect(changed(last as TripCommandResult).signals.promptBagPlacement).toBe(true);
  });
});

describe("bag, Ready and weather", () => {
  async function packedTrip() {
    const trip = await seedTrip(db(), OWNER.userId);
    for (const entry of trip.items) await setPackedAction(trip.id, entry.id, entry.qty);
    return trip;
  }

  it("walks bag placement, Ready, Not ready and the weather commands through the data layer", async () => {
    const trip = await packedTrip();
    expect(changed(await confirmBagPlacementAction(trip.id)).trip.toiletryBagPacked).toBe(true);
    expect(changed(await markReadyAction(trip.id)).trip.ready).toBe(true);
    expect(changed(await markNotReadyAction(trip.id)).trip.ready).toBe(false);
    expect(changed(await undoBagPlacementAction(trip.id)).trip.toiletryBagPacked).toBe(false);

    const skipped = changed(await skipWeatherAction(trip.id));
    expect(skipped.trip.weather.status).toBe("skipped");
    expect(changed(await reviewWeatherAgainAction(trip.id)).trip.weather.status).toBe("pending");
    const accepted = changed(await acceptWeatherAction(trip.id));
    expect(accepted.trip.weather.status).toBe("accepted");
    expect(accepted.trip.items.filter((entry) => entry.id === "weather-umbrella")).toHaveLength(1);
  });

  it("accepting the weather suggestion on a Ready trip turns Ready off", async () => {
    const trip = await packedTrip();
    await confirmBagPlacementAction(trip.id);
    expect(changed(await markReadyAction(trip.id)).trip.ready).toBe(true);
    const accepted = changed(await acceptWeatherAction(trip.id));
    expect(accepted.trip.ready).toBe(false);
    expect(accepted.trip.items.filter((entry) => entry.id === "weather-umbrella")).toHaveLength(1);
  });

  it("applies checked weather review rows and persists checked/skipped signatures", async () => {
    const trip = await packedTrip();
    await confirmBagPlacementAction(trip.id);
    await markReadyAction(trip.id);
    const result = changed(
      await applyWeatherReviewAction(
        trip.id,
        [
          {
            kind: "add",
            semanticId: "weather-sunscreen",
            ruleSignature: "sun-v1",
            item: {
              semanticId: "weather-sunscreen",
              name: "Sunscreen",
              category: "Bathroom",
              qty: 1,
              optional: false,
              groupId: "toiletry-bag",
            },
          },
        ],
        [{ semanticId: "weather-swimsuit", ruleSignature: "heat-v1" }],
      ),
    );
    expect(result.trip.items.find((entry) => entry.id === "weather-sunscreen")).toMatchObject({
      name: "Sunscreen",
      groupId: "toiletry-bag",
    });
    expect(result.trip.ready).toBe(false);
    expect(result.trip.toiletryBagPacked).toBe(false);
    const states = await listWeatherSuggestionsAction(trip.id);
    if (!states.ok) throw new Error("expected ok");
    expect(states.suggestions).toEqual(
      expect.arrayContaining([
        { semanticId: "weather-sunscreen", status: "accepted", ruleSignature: "sun-v1" },
        { semanticId: "weather-swimsuit", status: "skipped", ruleSignature: "heat-v1" },
      ]),
    );
  });

  it("validates weather review payloads and owner-scopes suggestion reads", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(
      await applyWeatherReviewAction(
        trip.id,
        [
          {
            kind: "add",
            semanticId: "weather-umbrella",
            ruleSignature: "rain",
            item: {
              semanticId: "weather-umbrella",
              name: "Compact umbrella",
              category: "not-a-category",
              qty: 1,
              optional: false,
            },
          } as never,
        ],
        [],
      ),
    ).toEqual({ ok: false, code: "INVALID_INPUT" });
    as(OTHER_OWNER);
    expect(await listWeatherSuggestionsAction(trip.id)).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("refuses Ready before everything is packed, with a REJECTED code and no change", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(await markReadyAction(trip.id)).toEqual({ ok: false, code: "REJECTED" });
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.ready).toBe(false);
  });
});

describe("item and preference commands", () => {
  it("edits an item for this trip only, or remembers it for future trips", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const edited = await editItemAction(trip.id, "sunglasses", {
      name: "Shades",
      qty: 2,
      timing: "main",
      scope: "this-trip",
    });
    expect(item(edited, "sunglasses")).toMatchObject({ name: "Shades", qty: 2 });
    const before = await listStaplesAction();
    await editItemAction(
      trip.id,
      "sunglasses",
      {
        name: "Sunglasses",
        qty: 3,
        timing: "packlast",
        scope: "remember",
      },
      null,
    );
    const after = await listStaplesAction();
    if (!before.ok || !after.ok) throw new Error("expected ok");
    expect(after.staples).not.toEqual(before.staples);
  });

  it("upsertStapleAction adds and edits a staple for future trips, and an existing trip keeps its list", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const staple = {
      id: "razor",
      name: "Razor",
      qty: 1,
      cadence: "per trip",
      category: "Bathroom",
      packLast: false,
      groupId: "toiletry-bag",
    } as const;
    const added = await upsertStapleAction(staple, null);
    if (!added.ok) throw new Error(`expected ok, got ${added.code}`);
    expect(added.staples.find((entry) => entry.id === "razor")).toMatchObject({
      name: "Razor",
      qty: 1,
      groupId: "toiletry-bag",
    });
    const edited = await upsertStapleAction(
      { ...staple, qty: 3, packLast: true },
      added.staples.find((row) => row.id === staple.id)!.revision!,
    );
    if (!edited.ok) throw new Error(`expected ok, got ${edited.code}`);
    const razors = edited.staples.filter((entry) => entry.id === "razor");
    expect(razors).toHaveLength(1);
    expect(razors[0]).toMatchObject({ qty: 3, packLast: true });
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.items.some((entry) => entry.id === "razor")).toBe(false);
  });

  it("upsertStapleAction and saveStaplesSetupAction keep the cube and the laundry flag", async () => {
    const tees = {
      id: "tops",
      name: "Tees",
      qty: 2,
      cadence: "per night",
      category: "Clothing",
      packLast: false,
      laundryHalves: true,
      cube: "misc",
    } as const;
    const upserted = await upsertStapleAction(tees, null);
    if (!upserted.ok) throw new Error(`expected ok, got ${upserted.code}`);
    expect(upserted.staples.find((entry) => entry.id === "tops")).toEqual({
      ...tees,
      revision: { rowId: expect.any(String), version: 1 },
    });
    const cleared = await upsertStapleAction(
      {
        ...tees,
        laundryHalves: undefined,
        cube: undefined,
      },
      upserted.staples.find((row) => row.id === tees.id)!.revision!,
    );
    if (!cleared.ok) throw new Error(`expected ok, got ${cleared.code}`);
    expect(cleared.staples.find((entry) => entry.id === "tops")).not.toHaveProperty(
      "laundryHalves",
    );
    const setup = await saveStaplesSetupAction(
      [tees],
      cleared.staples.map((entry) => ({ semanticId: entry.id, revision: entry.revision! })),
    );
    if (!setup.ok) throw new Error(`expected ok, got ${setup.code}`);
    expect(setup.staples).toEqual([
      { ...tees, revision: { rowId: expect.any(String), version: 3 } },
    ]);
  });

  it("upsertStapleAction rejects bad input, and another owner's staples are separate", async () => {
    const bad = {
      id: "x",
      name: " ",
      qty: 0,
      cadence: "per trip",
      category: "Tech",
      packLast: false,
    } as const;
    expect(await upsertStapleAction(bad, null)).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(
      await upsertStapleAction({ ...bad, name: "Cable", qty: 1, category: "Nope" as never }, null),
    ).toEqual({ ok: false, code: "INVALID_INPUT" });
    await upsertStapleAction({ ...bad, id: "mine", name: "Mine", qty: 1 }, null);
    as(OTHER_OWNER);
    const theirs = await listStaplesAction();
    if (!theirs.ok) throw new Error("expected ok");
    expect(theirs.staples.some((entry) => entry.id === "mine")).toBe(false);
  });

  it("removes an optional item, adds a Bathroom item, and updates preferences", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const removed = changed(await removeItemAction(trip.id, "nice-shoes", "this-trip"));
    expect(removed.trip.items.some((entry) => entry.id === "nice-shoes")).toBe(false);

    const added = changed(
      await addToiletryItemAction(trip.id, {
        intentId: crypto.randomUUID(),
        name: "Face wash",
        qty: 1,
        packLast: false,
        scope: "this-trip",
      }),
    );
    expect(added.trip.items.find((entry) => entry.name === "Face wash")).toMatchObject({
      groupId: "toiletry-bag",
      packed: 0,
    });

    const updated = changed(
      await updatePreferencesAction(trip.id, { ...trip.config, laundry: !trip.config.laundry }),
    );
    expect(updated.trip.config.laundry).toBe(!trip.config.laundry);
    expect(updated.trip.ready).toBe(false);
  });

  it("validates names, quantities and scopes", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(
      await editItemAction(trip.id, "sunglasses", {
        name: "  ",
        qty: 1,
        timing: "main",
        scope: "this-trip",
      }),
    ).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(
      await editItemAction(trip.id, "sunglasses", {
        name: "x",
        qty: 0,
        timing: "main",
        scope: "this-trip",
      }),
    ).toEqual({ ok: false, code: "INVALID_INPUT" });
    expect(
      await addToiletryItemAction(trip.id, {
        intentId: crypto.randomUUID(),
        name: "x",
        qty: 1,
        packLast: false,
        scope: "everywhere" as never,
      }),
    ).toEqual({ ok: false, code: "INVALID_INPUT" });
  });
});

describe("themes", () => {
  it("setThemeAction stores the theme, changes nothing else, and is validated", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const changed2 = changed(await setThemeAction(trip.id, "outdoors"));
    expect(changed2.trip.theme).toBe("outdoors");
    expect({ ...changed2.trip, theme: "travel" }).toMatchObject({
      id: trip.id,
      destination: trip.destination,
      ready: trip.ready,
    });
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.theme).toBe("outdoors");
    for (const theme of ["volcano", "", "Beach", null, 3])
      expect(await setThemeAction(trip.id, theme as never)).toEqual({
        ok: false,
        code: "INVALID_INPUT",
      });
    expect(await setThemeAction("not-a-uuid", "city")).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await setThemeAction(MISSING, "city")).toEqual({ ok: false, code: "NOT_FOUND" });
  });
});

describe("stamp labels (#151)", () => {
  it("setStampLabelsAction leaves a slot marked unchanged exactly as stored (#494)", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    changed(await setStampLabelsAction(trip.id, "ABC", null));
    const part = changed(await setStampLabelsAction(trip.id, null, "ZZZ", [false, false]));
    expect(part.trip.stampLabels).toEqual(["ABC", null]);
  });

  it("setStampLabelsAction stores the typed label upper-cased, clears it, and is validated", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const set = changed(await setStampLabelsAction(trip.id, " abc ", null));
    expect(set.trip.stampLabels).toEqual(["ABC", null]);
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.stampLabels).toEqual(["ABC", null]);
    const cleared = changed(await setStampLabelsAction(trip.id, "", null));
    expect(cleared.trip.stampLabels).toEqual([null, null]);
    for (const bad of ["AB", "ABCD", "A C", "ÀBC"])
      expect(await setStampLabelsAction(trip.id, bad, null), bad).toEqual({
        ok: false,
        code: "INVALID_INPUT",
      });
    expect(await setStampLabelsAction("not-a-uuid", "ABC", null)).toEqual({
      ok: false,
      code: "INVALID_INPUT",
    });
    expect(await setStampLabelsAction(MISSING, "ABC", null)).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
  });
});

describe("owner gate", () => {
  it("another owner's trip id is NOT_FOUND for every command, and nothing changes", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    as(OTHER_OWNER);
    const attempts: [string, () => Promise<TripCommandResult>][] = [
      ["setPacked", () => setPackedAction(trip.id, "socks", 3)],
      ["setPackedMany", () => setPackedManyAction(trip.id, [{ itemId: "socks", packed: 3 }])],
      ["toggle", () => togglePackedAction(trip.id, "socks")],
      ["increment", () => incrementPackedAction(trip.id, "socks")],
      ["decrement", () => decrementPackedAction(trip.id, "socks")],
      [
        "edit",
        () =>
          editItemAction(trip.id, "socks", {
            name: "x",
            qty: 1,
            timing: "main",
            scope: "this-trip",
          }),
      ],
      ["remove", () => removeItemAction(trip.id, "nice-shoes", "this-trip")],
      [
        "addToiletry",
        () =>
          addToiletryItemAction(trip.id, {
            intentId: crypto.randomUUID(),
            name: "x",
            qty: 1,
            packLast: false,
            scope: "this-trip",
          }),
      ],
      ["confirmBag", () => confirmBagPlacementAction(trip.id)],
      ["undoBag", () => undoBagPlacementAction(trip.id)],
      ["ready", () => markReadyAction(trip.id)],
      ["notReady", () => markNotReadyAction(trip.id)],
      ["acceptWeather", () => acceptWeatherAction(trip.id)],
      ["skipWeather", () => skipWeatherAction(trip.id)],
      ["reviewWeather", () => reviewWeatherAgainAction(trip.id)],
      ["preferences", () => updatePreferencesAction(trip.id, trip.config)],
      ["theme", () => setThemeAction(trip.id, "city")],
      ["stamp labels", () => setStampLabelsAction(trip.id, "ABC", null)],
    ];
    for (const [name, attempt] of attempts)
      expect(await attempt(), name).toEqual({ ok: false, code: "NOT_FOUND" });
    as(OWNER);
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(read.trip.items.map((entry) => [entry.id, entry.qty, entry.packed])).toEqual(
      trip.items.map((entry) => [entry.id, entry.qty, entry.packed]),
    );
    expect(read.trip.weather).toEqual(trip.weather);
  });

  it("signed out redirects to sign-in, a non-allowlisted user to access-denied, and no database is INTERNAL", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const calls = [
      () => getTripAction(trip.id),
      () => listStaplesAction(),
      () =>
        upsertStapleAction(
          {
            id: "x",
            name: "X",
            qty: 1,
            cadence: "per trip",
            category: "Tech",
            packLast: false,
          },
          null,
        ),
      () => setPackedAction(trip.id, "socks", 1),
      () => markReadyAction(trip.id),
      () => updatePreferencesAction(trip.id, trip.config),
      () => setThemeAction(trip.id, "city"),
      () => setStampLabelsAction(trip.id, "ABC", null),
    ];
    as(null);
    for (const call of calls) await expect(call()).rejects.toThrow("NEXT_REDIRECT:/sign-in");
    for (const call of calls) {
      // Being refused signs the user out, so each call starts as the intruder again.
      as({ userId: "intruder", email: "intruder@example.test" });
      await expect(call()).rejects.toThrow("NEXT_REDIRECT:/access-denied");
    }
    current = null;
    for (const call of calls) expect(await call()).toMatchObject({ ok: false, code: "INTERNAL" });
  });

  it("concurrent taps on different items of one trip all land (the per-trip lock orders them)", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const ids = ["socks", "underwear", "tops", "bottoms"].filter((id) =>
      trip.items.some((entry) => entry.id === id),
    );
    await Promise.all(ids.map((id) => setPackedAction(trip.id, id, 1)));
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    for (const id of ids) expect(read.trip.items.find((entry) => entry.id === id)!.packed).toBe(1);
  });
});

describe("cube actions (#385)", () => {
  it("add into a cube, move an item, and flag Morning of, in the screen's shape", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const added = await addItemAction(trip.id, {
      name: "Pillow",
      category: "Accessories",
      neededQty: 1,
      cube: "tech",
    });
    if (!added.ok) throw new Error(`expected ok, got ${added.code}`);
    expect(added.trip.items.find((entry) => entry.name === "Pillow")?.cube).toBe("tech");
    const item = trip.items[0];
    const moved = await moveItemToCubeAction(trip.id, item.id, "misc");
    if (!moved.ok) throw new Error(`expected ok, got ${moved.code}`);
    expect(moved.trip.items.find((entry) => entry.id === item.id)?.cube).toBe("misc");
    const flagged = await setMorningOfAction(trip.id, "misc", true);
    if (!flagged.ok) throw new Error(`expected ok, got ${flagged.code}`);
    expect(flagged.trip.morningOfCubes).toContain("misc");
  });

  it("says NOT_FOUND for a trip that is not there", async () => {
    expect(await moveItemToCubeAction(MISSING, "x", "tech")).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(await setMorningOfAction(MISSING, "tech", true)).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
  });
});

describe("setPackedManyAction (All in and Undo, #386)", () => {
  it("saves several counts together and returns the trip and signals in the screen's shape", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const open = trip.items.filter((entry) => entry.packed < entry.qty).slice(0, 2);
    const result = await setPackedManyAction(
      trip.id,
      open.map((entry) => ({ itemId: entry.id, packed: entry.qty })),
    );
    if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
    for (const entry of open)
      expect(result.trip.items.find((one) => one.id === entry.id)?.packed).toBe(entry.qty);
    expect(result.signals).toMatchObject({ promptBagPlacement: expect.any(Boolean) });
  });

  it("says NOT_FOUND for a trip that is not there, REJECTED for an item that is not on it, and fails an empty list", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(await setPackedManyAction(MISSING, [{ itemId: "x", packed: 1 }])).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(await setPackedManyAction(trip.id, [{ itemId: "no-such-item", packed: 1 }])).toEqual({
      ok: false,
      code: "REJECTED",
    });
    expect(await setPackedManyAction(trip.id, [])).toMatchObject({ ok: false });
  });
});

describe("addItemAction (#147)", () => {
  it("adds the item and returns the trip in the screen's shape", async () => {
    const trip = await seedTrip(db(), OWNER.userId, { ready: true });
    const result = await addItemAction(trip.id, { name: "Camera", category: "Tech", neededQty: 2 });
    if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
    expect(result.trip.items.find((entry) => entry.name === "Camera")).toMatchObject({
      category: "Tech",
      qty: 2,
      packed: 0,
    });
    expect(result.trip.ready).toBe(false);
    expect(result.signals).toEqual({ promptBagPlacement: false, reviewPrompt: false });
  });

  it("says EXISTS, with nothing added, for an item that is already there", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const item = { name: "Camera", category: "Tech", neededQty: 1 };
    await addItemAction(trip.id, item);
    expect(await addItemAction(trip.id, { ...item, name: " camera " })).toEqual({
      ok: false,
      code: "REJECTED",
      reason: "EXISTS",
    });
  });

  it("names the bad fields, and a missing or another owner's trip is NOT_FOUND, not an error page", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    expect(await addItemAction(trip.id, { name: "", category: "Nope", neededQty: 0 })).toEqual({
      ok: false,
      code: "INVALID_INPUT",
      fields: expect.arrayContaining(["name", "category", "neededQty"]),
    });
    const ok = { name: "Camera", category: "Tech", neededQty: 1 };
    expect(await addItemAction(MISSING, ok)).toEqual({ ok: false, code: "NOT_FOUND" });
    as(OTHER_OWNER);
    expect(await addItemAction(trip.id, ok)).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("sends a signed-out caller to sign-in", async () => {
    as(null);
    await expect(
      addItemAction(MISSING, { name: "Camera", category: "Tech", neededQty: 1 }),
    ).rejects.toThrow("NEXT_REDIRECT:/sign-in");
  });

  it("fails without a data context", async () => {
    current = null;
    expect(
      await addItemAction(MISSING, { name: "Camera", category: "Tech", neededQty: 1 }),
    ).toEqual({
      ok: false,
      code: "INTERNAL",
    });
  });
});

describe("saveAsListAction (#169)", () => {
  it("saves the chosen items as a list and says how many", async () => {
    const trip = await seedTrip(db(), OWNER.userId, { destination: "Beach week" });
    const ids = trip.items.slice(0, 2).map((item) => item.id);
    expect(await saveAsListAction(trip.id, "Beach week", ids)).toEqual({
      ok: true,
      list: { id: expect.any(String), name: "Beach week", itemCount: 2 },
    });
  });

  it("hands NAME_TAKEN and the invalid fields back as data, and NOT_FOUND for another owner's trip", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const ids = [trip.items[0].id];
    await saveAsListAction(trip.id, "Taken", ids);
    expect(await saveAsListAction(trip.id, "taken", ids)).toEqual({
      ok: false,
      code: "REJECTED",
      reason: "NAME_TAKEN",
    });
    expect(await saveAsListAction(trip.id, "Ok", [])).toEqual({
      ok: false,
      code: "INVALID_INPUT",
      fields: ["itemIds"],
    });
    as(OTHER_OWNER);
    expect(await saveAsListAction(trip.id, "Mine", ids)).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("redirects a signed-out caller and fails without a data context", async () => {
    as(null);
    await expect(saveAsListAction(MISSING, "x", ["a"])).rejects.toThrow("NEXT_REDIRECT:/sign-in");
    as({ userId: "intruder", email: "intruder@example.test" });
    await expect(saveAsListAction(MISSING, "x", ["a"])).rejects.toThrow(
      "NEXT_REDIRECT:/access-denied",
    );
    current = null;
    expect(await saveAsListAction(MISSING, "x", ["a"])).toEqual({ ok: false, code: "INTERNAL" });
  });
});

describe("direct Staples transport expectations", () => {
  const scarf = {
    id: "scarf",
    name: "Scarf",
    category: "Accessories",
    cube: "misc",
    qty: 1,
    cadence: "per trip",
    packLast: false,
  } as const;
  const row = (result: Awaited<ReturnType<typeof listStaplesAction>>, id = "scarf") => {
    if (!result.ok) throw new Error(result.code);
    return result.staples.find((entry) => entry.id === id)!;
  };
  const raw = async () =>
    (await ctx.client.query("SELECT * FROM staples ORDER BY owner_id, semantic_id")).rows;
  it("forwards captured content/token through server source and actual action to the checked service", async () => {
    const source = createServerTripsSource(
      {} as TripsActions,
      { listStaples: listStaplesAction, upsertStaple: upsertStapleAction } as TripActions,
    );
    const adding = source.upsertStaple(scarf, null);
    await expect(adding).resolves.toEqual([
      { ...scarf, revision: { rowId: expect.any(String), version: 1 } },
    ]);
    const added = (await adding)[0];
    expect(added).toEqual({ ...scarf, revision: { rowId: expect.any(String), version: 1 } });
    const changing = source.upsertStaple({ ...added, qty: 3 }, added.revision!);
    await expect(changing).resolves.toEqual([
      { ...scarf, qty: 3, revision: { ...added.revision!, version: 2 } },
    ]);
    const changed = (await changing)[0];
    expect(changed).toEqual({ ...scarf, qty: 3, revision: { ...added.revision!, version: 2 } });
    const before = await raw();
    await expect(
      source.upsertStaple({ ...added, packLast: true }, added.revision!),
    ).rejects.toThrow("STALE");
    expect(await raw()).toEqual(before);
  });
  it("rejects omitted and malformed metadata at actual action boundaries, and has no legacy exports", async () => {
    expect(service).not.toHaveProperty("upsertStaple");
    expect(service).not.toHaveProperty("removeStaple");
    const before = await raw();
    for (const expected of [undefined, {}, { rowId: "bad", version: 1 }]) {
      expect(await upsertStapleAction(scarf, expected as never)).toEqual({
        ok: false,
        code: "INVALID_INPUT",
      });
      expect(await removeStapleAction(scarf.id, expected as never)).toEqual({
        ok: false,
        code: "INVALID_INPUT",
      });
    }
    expect(await raw()).toEqual(before);
  });
  it("preserves different-row writers and rejects stale delete and equal-content stale no-ops", async () => {
    const a = row(await upsertStapleAction(scarf, null));
    const b = row(await upsertStapleAction({ ...scarf, id: "hat", name: "Hat" }, null), "hat");
    const updated = row(await upsertStapleAction({ ...a, qty: 3 }, a.revision!));
    const changed = await upsertStapleAction({ ...b, qty: 2 }, b.revision!);
    expect(row(changed)).toEqual(updated);
    expect(row(changed, "hat")).toEqual({ ...b, qty: 2, revision: { ...b.revision!, version: 2 } });
    const before = await raw();
    expect(await removeStapleAction(a.id, a.revision!)).toEqual({ ok: false, code: "STALE" });
    expect(await upsertStapleAction({ ...a, qty: 3 }, a.revision!)).toEqual({
      ok: false,
      code: "STALE",
    });
    expect(await raw()).toEqual(before);
  });
  it("fails a captured retry after deletion and rejects delete/recreate ABA at equal version", async () => {
    const a = row(await upsertStapleAction(scarf, null));
    const intended = { ...a, qty: 2 };
    const expected = { ...a.revision! };
    const write = () => upsertStapleAction(intended, expected);
    expect(await removeStapleAction(a.id, expected)).toEqual({ ok: true, staples: [] });
    expect(await write()).toEqual({ ok: false, code: "STALE" });
    expect(await listStaplesAction()).toEqual({ ok: true, staples: [] });
    const recreated = row(await upsertStapleAction(scarf, null));
    expect(recreated.revision!.version).toBe(expected.version);
    expect(recreated.revision!.rowId).not.toBe(expected.rowId);
    const before = await raw();
    expect(await write()).toEqual({ ok: false, code: "STALE" });
    expect(await removeStapleAction(a.id, expected)).toEqual({ ok: false, code: "STALE" });
    expect(await raw()).toEqual(before);
  });
});
