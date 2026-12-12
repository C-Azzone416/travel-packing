// #553 through the real server action, service and a migrated PGlite database: a committed Bathroom-item add whose
// reply is lost (simulated by discarding it) and then retried with the same captured intent creates nothing twice.
// Response loss is simulated; this is not a physical transport failure or a concurrent PostgreSQL session.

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
import * as service from "@/server/data/service";
import { toiletryReceipts } from "@/server/data/toiletry-receipts";
import type { NewToiletryItem } from "./trips-source";

let current: DataContext | null = null;
vi.mock("@/server/data/runtime", () => ({ getDataContext: async () => current }));
let failStaples = false;
vi.mock("@/server/data/staple-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/data/staple-store")>();
  return {
    ...original,
    saveStaples: async (...args: Parameters<typeof original.saveStaples>) => {
      if (failStaples) throw new Error("staples write failed");
      return original.saveStaples(...args);
    },
  };
});

import {
  addToiletryItemAction,
  editItemAction,
  getTripAction,
  listStaplesAction,
  removeItemAction,
  setPackedAction,
} from "./trip-actions";

let ctx: Awaited<ReturnType<typeof createMigratedDb>>;
const fake = createFakeAuth();
const db = () => ctx.db as unknown as Db;
const as = (user: typeof OWNER) => signedInAs(fake, user);
const INTENT = "6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60";
const OTHER_INTENT = "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d";

beforeAll(async () => {
  ctx = await createMigratedDb();
});
beforeEach(async () => {
  await resetData(ctx.client);
  as(OWNER);
  current = makeContext(db(), fake);
  failStaples = false;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await ctx.client.close();
});

const item = (over: Partial<NewToiletryItem> = {}): NewToiletryItem =>
  Object.freeze({
    intentId: INTENT,
    name: "Face wash",
    qty: 2,
    packLast: true,
    scope: "remember",
    ...over,
  });
const rows = async (sql: string) => (await ctx.client.query<Record<string, unknown>>(sql)).rows;
/** Every row the add can touch, including timestamps and progress: any write shows up here. */
const state = async () => ({
  trips:
    await rows(`SELECT id, owner_id, ready, toiletry_bag_packed, updated_at::text, deleted_at::text
    FROM trips ORDER BY id`),
  items:
    await rows(`SELECT i.trip_id, i.semantic_id, i.name, i.qty, i.section, i.sort_order, p.packed, p.updated_at::text AS progress_at
    FROM trip_items i LEFT JOIN trip_item_progress p ON p.item_id = i.id ORDER BY i.trip_id, i.semantic_id`),
  staples:
    await rows(`SELECT owner_id, semantic_id, name, qty, pack_last, id, version, updated_at::text
    FROM staples ORDER BY owner_id, semantic_id`),
  receipts: await rows(`SELECT * FROM toiletry_creation_receipts ORDER BY owner_id, intent_id`),
});
const washes = async () =>
  rows(`SELECT trip_id, semantic_id FROM trip_items WHERE name = 'Face wash' ORDER BY semantic_id`);
const stapleWashes = async () => rows(`SELECT semantic_id FROM staples WHERE name = 'Face wash'`);

describe("toiletry creation receipts through the action (#553)", () => {
  it("a lost reply then Retry of the same intent creates one item and one Staple, writing nothing", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const intent = item();
    const first = await addToiletryItemAction(trip.id, intent); // committed; its reply is "lost"
    expect(first.ok).toBe(true);
    const committed = await state();
    expect(committed.receipts).toEqual([
      expect.objectContaining({
        owner_id: OWNER.userId,
        intent_id: INTENT,
        trip_id: trip.id,
        original_name: "Face wash",
        original_qty: 2,
        original_pack_last: true,
        original_scope: "remember",
      }),
    ]);
    const retry = await addToiletryItemAction(trip.id, intent);
    expect(await state()).toEqual(committed);
    expect(await washes()).toHaveLength(1);
    expect(await stapleWashes()).toHaveLength(1);
    if (!retry.ok || !first.ok) throw new Error("expected ok");
    // The replay is a fresh read (the first reply was built by the domain, which leaves the cube implied).
    const read = await getTripAction(trip.id);
    if (!read.ok) throw new Error("expected ok");
    expect(retry.trip).toEqual(read.trip);
    expect(retry.trip.updatedAt).toBe(first.trip.updatedAt);
    expect(retry.signals).toEqual({ promptBagPlacement: false, reviewPrompt: false });
    const listed = await listStaplesAction();
    if (!listed.ok) throw new Error("expected ok");
    expect(retry.staples).toEqual(listed.staples);
  });

  it("the this-trip path is protected too, and its replay creates no Staple", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const intent = item({ scope: "this-trip" });
    await addToiletryItemAction(trip.id, intent);
    const committed = await state();
    await addToiletryItemAction(trip.id, intent);
    expect(await state()).toEqual(committed);
    expect(await washes()).toHaveLength(1);
    expect(await stapleWashes()).toHaveLength(0);
  });

  it("returns current state after later progress, edits and removal, never restoring the original", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const intent = item();
    await addToiletryItemAction(trip.id, intent);
    const id = String((await washes())[0].semantic_id);
    expect((await setPackedAction(trip.id, id, 1)).ok).toBe(true);
    const staples = await listStaplesAction();
    if (!staples.ok) throw new Error("expected ok");
    const expected = staples.staples.find((row) => row.id === id)!.revision!;
    const edited = await editItemAction(
      trip.id,
      id,
      { name: "Gentle wash", qty: 3, timing: "main", scope: "remember" },
      expected,
    );
    expect(edited.ok).toBe(true);
    const afterEdit = await state();
    const replay = await addToiletryItemAction(trip.id, intent);
    expect(await state()).toEqual(afterEdit);
    if (!replay.ok) throw new Error("expected ok");
    expect(replay.trip.items.find((row) => row.id === id)).toMatchObject({
      name: "Gentle wash",
      qty: 3,
      packed: 1,
    });

    const fresh = await listStaplesAction();
    if (!fresh.ok) throw new Error("expected ok");
    const revision = fresh.staples.find((row) => row.id === id)!.revision!;
    expect((await removeItemAction(trip.id, id, "remember", revision)).ok).toBe(true);
    const removed = await state();
    expect(await addToiletryItemAction(trip.id, intent)).toMatchObject({ ok: true });
    expect(await state()).toEqual(removed);
    expect(await rows(`SELECT 1 FROM trip_items WHERE semantic_id = '${id}'`)).toEqual([]);
    expect(await rows(`SELECT 1 FROM staples WHERE semantic_id = '${id}'`)).toEqual([]);
  });

  it.each([
    ["name", { name: "Soap" }],
    ["qty", { qty: 3 }],
    ["pack last", { packLast: false }],
    ["scope", { scope: "this-trip" as const }],
  ])("refuses a changed %s under the same intent as STALE, writing nothing", async (_, change) => {
    const trip = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item());
    const committed = await state();
    expect(await addToiletryItemAction(trip.id, item(change))).toEqual({
      ok: false,
      code: "STALE",
    });
    expect(await state()).toEqual(committed);
  });

  it("treats a trimmed name as the same request", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item());
    const committed = await state();
    expect(await addToiletryItemAction(trip.id, item({ name: "  Face wash " }))).toMatchObject({
      ok: true,
    });
    expect(await state()).toEqual(committed);
  });

  it("refuses the same intent on another of the owner's trips as STALE", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const second = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item());
    const committed = await state();
    expect(await addToiletryItemAction(second.id, item())).toEqual({ ok: false, code: "STALE" });
    expect(await state()).toEqual(committed);
  });

  it("isolates owners: another owner's trip is NOT_FOUND and the same id is independent", async () => {
    const mine = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(mine.id, item());
    const committed = await state();
    as(OTHER_OWNER);
    expect(await addToiletryItemAction(mine.id, item())).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await addToiletryItemAction(mine.id, item({ name: "Soap" }))).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(await state()).toEqual(committed);
    const theirs = await seedTrip(db(), OTHER_OWNER.userId);
    expect(await addToiletryItemAction(theirs.id, item({ name: "Soap" }))).toMatchObject({
      ok: true,
    });
    expect(
      await rows(
        `SELECT owner_id, original_name FROM toiletry_creation_receipts ORDER BY owner_id`,
      ),
    ).toEqual([
      { owner_id: OWNER.userId, original_name: "Face wash" },
      { owner_id: OTHER_OWNER.userId, original_name: "Soap" },
    ]);
  });

  it.each([undefined, "", "not-a-uuid"])(
    "refuses a missing or malformed intent %j as INVALID_INPUT for both scopes",
    async (intentId) => {
      const trip = await seedTrip(db(), OWNER.userId);
      const before = await state();
      for (const scope of ["this-trip", "remember"] as const)
        expect(
          await addToiletryItemAction(trip.id, {
            ...item({ scope }),
            intentId: intentId as string,
          }),
        ).toEqual({ ok: false, code: "INVALID_INPUT" });
      expect(await state()).toEqual(before);
    },
  );

  it("a new intent with the same content is a new item", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item({ scope: "this-trip" }));
    await addToiletryItemAction(trip.id, item({ scope: "this-trip", intentId: OTHER_INTENT }));
    expect(await washes()).toHaveLength(2);
    expect(await rows(`SELECT intent_id FROM toiletry_creation_receipts`)).toHaveLength(2);
  });

  it("a failure while writing the receipt rolls back the item and Staple; Retry then creates once", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const before = await state();
    const spy = vi
      .spyOn(toiletryReceipts, "record")
      .mockRejectedValueOnce(new Error("receipt insert failed"));
    expect(await addToiletryItemAction(trip.id, item())).toEqual({ ok: false, code: "INTERNAL" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(before);
    expect((await addToiletryItemAction(trip.id, item())).ok).toBe(true);
    expect(await washes()).toHaveLength(1);
    expect(await stapleWashes()).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM toiletry_creation_receipts`)).toHaveLength(1);
  });

  it("a failure before the Staple write rolls back everything, including no receipt", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    const before = await state();
    failStaples = true;
    expect(await addToiletryItemAction(trip.id, item())).toEqual({ ok: false, code: "INTERNAL" });
    expect(await state()).toEqual(before);
    failStaples = false;
    expect((await addToiletryItemAction(trip.id, item())).ok).toBe(true);
    expect(await washes()).toHaveLength(1);
  });

  it("a deleted trip is NOT_FOUND and keeps its receipt, so restore then Retry is safe; a purge removes it", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item());
    expect((await service.removeTrip(current!, { tripId: trip.id })).ok).toBe(true);
    expect(await addToiletryItemAction(trip.id, item())).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await rows(`SELECT 1 FROM toiletry_creation_receipts`)).toHaveLength(1);
    expect((await service.undoRemoveTrip(current!, { tripId: trip.id })).ok).toBe(true);
    const restored = await state();
    await addToiletryItemAction(trip.id, item());
    expect(await state()).toEqual(restored);
    expect(await washes()).toHaveLength(1);

    expect((await service.removeTrip(current!, { tripId: trip.id })).ok).toBe(true);
    // A hard purge deletes the soft-deleted trip row (src/server/db/retention.ts); user paths may not import the helper.
    await ctx.client.query(`DELETE FROM trips WHERE id = $1 AND deleted_at IS NOT NULL`, [trip.id]);
    expect(await rows(`SELECT 1 FROM toiletry_creation_receipts`)).toEqual([]);
  });

  it("account deletion cascades the receipts", async () => {
    const trip = await seedTrip(db(), OWNER.userId);
    await addToiletryItemAction(trip.id, item());
    await ctx.client.query(`DELETE FROM users WHERE id = $1`, [OWNER.userId]);
    expect(await rows(`SELECT 1 FROM toiletry_creation_receipts`)).toEqual([]);
  });
});
