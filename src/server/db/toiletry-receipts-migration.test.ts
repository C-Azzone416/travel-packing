// Migration 0016 (#553) on a real (in-memory) Postgres: an existing synthetic account, trips, items and Staples are
// untouched and get no receipt (no backfill), the receipt keys, checks and cascades hold, and it rolls down and up again.

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./__fixtures__/db";
import { loadMigrations, migrateDown, migrateUp } from "./migrator";

const client = new PGlite();
const migrations = loadMigrations(MIGRATIONS_DIR);
const index = migrations.findIndex((m) => m.tag === "0016_toiletry_creation_receipts");
const BEFORE = migrations.slice(0, index);
const THROUGH = migrations.slice(0, index + 1);
const TRIP = "00000000-0000-4000-8000-000000000016";
const OTHER_TRIP = "00000000-0000-4000-8000-000000000017";
const INTENT = "00000000-0000-4000-8000-0000000000a1";

beforeEach(async () => {
  await client.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
});
afterAll(async () => client.close());

const rows = async <T = Record<string, unknown>>(sql: string) => (await client.query<T>(sql)).rows;
const snapshot = async () => ({
  users: await rows(`SELECT id, appearance FROM users ORDER BY id`),
  trips: await rows(`SELECT id, owner_id, destination, updated_at::text FROM trips ORDER BY id`),
  items: await rows(`SELECT trip_id, semantic_id, name, qty FROM trip_items ORDER BY semantic_id`),
  staples: await rows(`SELECT semantic_id, name, version FROM staples ORDER BY semantic_id`),
});

async function seedBefore(): Promise<void> {
  await migrateUp(client, BEFORE);
  await client.exec(`INSERT INTO users (id) VALUES ('owner-a'), ('owner-b')`);
  await client.exec(`
    INSERT INTO trips (id, owner_id, destination, start_date, end_date, days, daily_days) VALUES
      ('${TRIP}', 'owner-a', 'Exampleville', '2030-05-01', '2030-05-04', 4, 3),
      ('${OTHER_TRIP}', 'owner-b', 'Sampleton', '2030-06-01', '2030-06-02', 2, 1)`);
  await client.exec(`
    INSERT INTO trip_items (trip_id, owner_id, semantic_id, name, category, qty, group_id)
    VALUES ('${TRIP}', 'owner-a', 'toiletry-legacy', 'Face wash', 'Toiletries', 1, 'toiletry-bag')`);
  await client.exec(`
    INSERT INTO staples (owner_id, semantic_id, name, category, qty, cadence, group_id)
    VALUES ('owner-a', 'toiletry-legacy', 'Face wash', 'Toiletries', 1, 'per trip', 'toiletry-bag')`);
}

const receipt = (over: Record<string, string> = {}) => {
  const values = {
    owner_id: "'owner-a'",
    intent_id: `'${INTENT}'`,
    trip_id: `'${TRIP}'`,
    original_name: "'Face wash'",
    original_qty: "1",
    original_pack_last: "false",
    original_scope: "'remember'",
    ...over,
  };
  return `INSERT INTO toiletry_creation_receipts (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
};
const failsWith = async (sql: string, constraint: string) => {
  await expect(client.exec(sql)).rejects.toThrow(constraint);
};

describe("0016_toiletry_creation_receipts", () => {
  it("follows 0015", () => {
    expect(index).toBeGreaterThan(0);
    expect(migrations[index - 1].tag).toBe("0015_suitcase_home_origin_mode_name");
  });

  it("is additive: existing rows are untouched and no receipt is backfilled", async () => {
    await seedBefore();
    const before = await snapshot();
    await migrateUp(client, THROUGH);
    expect(await snapshot()).toEqual(before);
    expect(await rows(`SELECT * FROM toiletry_creation_receipts`)).toEqual([]);
  });

  it("keys receipts by owner and intent, and checks name, quantity, scope and trip ownership", async () => {
    await seedBefore();
    await migrateUp(client, THROUGH);
    await client.exec(receipt());
    await failsWith(receipt(), "toiletry_creation_receipts_pk");
    // The same random id for another owner is independent.
    await client.exec(receipt({ owner_id: "'owner-b'", trip_id: `'${OTHER_TRIP}'` }));
    // A receipt can never name another owner's trip.
    await failsWith(
      receipt({ intent_id: `'${TRIP}'`, trip_id: `'${OTHER_TRIP}'` }),
      "toiletry_creation_receipts_trip_fk",
    );
    const fresh = (n: number) => `'00000000-0000-4000-8000-0000000000b${n}'`;
    await failsWith(
      receipt({ intent_id: fresh(1), original_name: "' Face wash'" }),
      "toiletry_creation_receipts_name_valid",
    );
    await failsWith(
      receipt({ intent_id: fresh(2), original_name: "''" }),
      "toiletry_creation_receipts_name_valid",
    );
    await failsWith(
      receipt({ intent_id: fresh(3), original_name: `'${"x".repeat(121)}'` }),
      "toiletry_creation_receipts_name_valid",
    );
    await client.exec(receipt({ intent_id: fresh(4), original_name: `'${"x".repeat(120)}'` }));
    for (const qty of ["0", "1000"])
      await failsWith(
        receipt({ intent_id: fresh(5), original_qty: qty }),
        "toiletry_creation_receipts_qty_range",
      );
    await client.exec(receipt({ intent_id: fresh(6), original_qty: "999" }));
    await failsWith(
      receipt({ intent_id: fresh(7), original_scope: "'everywhere'" }),
      "toiletry_creation_receipts_scope_known",
    );
    await failsWith(receipt({ intent_id: fresh(8), owner_id: "'nobody'" }), "owner_id_users_id_fk");
  });

  it("keeps receipts through a soft delete and removes them with a purge or the account", async () => {
    await seedBefore();
    await migrateUp(client, THROUGH);
    await client.exec(receipt());
    await client.exec(receipt({ owner_id: "'owner-b'", trip_id: `'${OTHER_TRIP}'` }));
    await client.exec(`UPDATE trips SET deleted_at = now() WHERE id = '${TRIP}'`);
    expect(await rows(`SELECT owner_id FROM toiletry_creation_receipts ORDER BY owner_id`)).toEqual(
      [{ owner_id: "owner-a" }, { owner_id: "owner-b" }],
    );
    await client.exec(`DELETE FROM trips WHERE id = '${TRIP}'`);
    expect(await rows(`SELECT owner_id FROM toiletry_creation_receipts`)).toEqual([
      { owner_id: "owner-b" },
    ]);
    await client.exec(`DELETE FROM users WHERE id = 'owner-b'`);
    expect(await rows(`SELECT * FROM toiletry_creation_receipts`)).toEqual([]);
  });

  it("rolls down to 0015 (table gone, receipts lost, other data kept) and up again", async () => {
    await seedBefore();
    await migrateUp(client, THROUGH);
    await client.exec(receipt());
    const kept = await snapshot();
    expect(await migrateDown(client, THROUGH, 1)).toEqual(["0016_toiletry_creation_receipts"]);
    expect(
      await rows(
        `SELECT 1 FROM information_schema.tables WHERE table_name = 'toiletry_creation_receipts'`,
      ),
    ).toEqual([]);
    expect(await snapshot()).toEqual(kept);
    await migrateUp(client, THROUGH);
    expect(await rows(`SELECT * FROM toiletry_creation_receipts`)).toEqual([]);
    await client.exec(receipt());
    expect(await snapshot()).toEqual(kept);
  });
});
