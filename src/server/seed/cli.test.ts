import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createMigratedDb } from "../db/__fixtures__/db";
import type { Db } from "../db/retention";
import * as schema from "../db/schema";
import {
  DEFAULT_LOCAL_DIR,
  DEFAULT_OWNER_ID,
  openLocalDb,
  realDeps,
  runSeedCli,
  type SeedCliDeps,
} from "./cli";
import { sampleTripId } from "./sample-data";

// Only this file: the remote opener must build the app's pooled connection, but no test ever connects.
vi.mock("../db/neon", () => ({ createAppDb: (url: string) => ({ fakeDbFor: url }) }));

const scratch = mkdtempSync(join(tmpdir(), "seed-cli-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** One in-memory database shared by the fake openers, so the CLI really seeds something we can inspect. */
async function fakeDeps() {
  const { client, db: migrated } = await createMigratedDb();
  onTestFinished(() => client.close());
  const db = migrated as unknown as Db;
  const logs: string[] = [];
  const closed: string[] = [];
  const opened: string[] = [];
  const deps: SeedCliDeps = {
    today: () => "2026-10-16",
    openLocal: async (dir) => {
      opened.push(`local:${dir}`);
      return { db, close: async () => void closed.push("local") };
    },
    openRemote: async (url) => {
      opened.push(`remote:${url}`);
      return { db, close: async () => void closed.push("remote") };
    },
    log: (line) => logs.push(line),
  };
  const tripOwners = async () =>
    (await client.query<{ owner_id: string }>("SELECT DISTINCT owner_id FROM trips")).rows.map(
      (row) => row.owner_id,
    );
  return { client, deps, logs, closed, opened, tripOwners };
}

/** A refusal must happen before either opener runs, even when opening would itself fail. */
async function expectRefused(
  argv: string[],
  env: Record<string, string | undefined>,
  reason: string,
) {
  const open = vi.fn(async () => {
    throw new Error("Unexpected database open");
  });
  const today = vi.fn(() => "2026-10-16");
  const logs: string[] = [];
  const code = await runSeedCli(argv, env, {
    openLocal: open,
    openRemote: open,
    today,
    log: (line) => logs.push(line),
  });
  expect(open).not.toHaveBeenCalled();
  expect(today).not.toHaveBeenCalled();
  expect(code).toBe(1);
  expect(logs).toEqual([`db:seed refused: ${reason}`]);
}

const REMOTE = "postgres://user:pw@ep-dev-branch-123.us-west-2.aws.neon.tech/devdb";
const ALLOW_REMOTE = { SEED_ALLOWED_HOSTS: "ep-dev-branch-123.us-west-2.aws.neon.tech" };

describe("runSeedCli: local", () => {
  it("seeds a local database by default and prints only a summary", async () => {
    const { deps, logs, closed, opened, tripOwners } = await fakeDeps();
    expect(await runSeedCli([], {}, deps)).toBe(0);
    expect(opened).toEqual([`local:${DEFAULT_LOCAL_DIR}`]);
    expect(await tripOwners()).toEqual([DEFAULT_OWNER_ID]);
    expect(logs).toEqual(["seeded synthetic data: 2 trips and 11 staples for one owner"]);
    expect(closed).toEqual(["local"]);
  });

  it.each([
    [["--pglite", "/tmp/x"], "/tmp/x"],
    [["--pglite=/tmp/y"], "/tmp/y"],
    [["--pglite"], DEFAULT_LOCAL_DIR],
  ])("reads the local directory from %j", async (argv, dir) => {
    const { deps, opened } = await fakeDeps();
    await runSeedCli(argv, {}, deps);
    expect(opened).toEqual([`local:${dir}`]);
  });

  it.each([
    [["--owner", "cli-owner"], {}, "cli-owner"],
    [["--owner=cli-owner"], {}, "cli-owner"],
    [[], { SEED_OWNER_ID: " env-owner " }, "env-owner"],
    [["--owner", "cli-owner"], { SEED_OWNER_ID: "env-owner" }, "cli-owner"],
    [["--owner"], {}, DEFAULT_OWNER_ID],
  ])("picks the owner from %j and env %j", async (argv, env, owner) => {
    const { deps, tripOwners } = await fakeDeps();
    await runSeedCli(argv, env, deps);
    expect(await tripOwners()).toEqual([owner]);
  });

  it("dates the sample trips from the injected run date, not a fixed one", async () => {
    const { client, deps } = await fakeDeps();
    expect(await runSeedCli([], {}, { ...deps, today: () => "2030-05-01" })).toBe(0);
    const { rows } = await client.query<{
      destination: string;
      start_date: string;
      end_date: string;
    }>(
      "SELECT destination, start_date::text AS start_date, end_date::text AS end_date FROM trips ORDER BY start_date",
    );
    expect(rows).toEqual([
      { destination: "Lisbon", start_date: "2030-03-19", end_date: "2030-03-23" },
      { destination: "San Diego", start_date: "2030-05-08", end_date: "2030-05-12" },
    ]);
    const forecast = await client.query<{ label: string }>(
      "SELECT w.label FROM weather_suggestions w JOIN trips t ON t.id = w.trip_id WHERE t.destination = 'San Diego'",
    );
    expect(forecast.rows[0]?.label).toBe("Close forecast");
  });

  it("ignores unknown arguments", async () => {
    const { deps } = await fakeDeps();
    expect(await runSeedCli(["--whatever", "x"], {}, deps)).toBe(0);
  });
});

describe("runSeedCli: remote", () => {
  it("needs --yes before touching a remote database, and opens nothing without it", async () => {
    await expectRefused(
      [],
      { SEED_DATABASE_URL: REMOTE, ...ALLOW_REMOTE },
      "seeding a remote database needs --yes",
    );
  });

  it("seeds a remote database named by SEED_DATABASE_URL when confirmed", async () => {
    const { deps, closed, opened, tripOwners } = await fakeDeps();
    const env = { SEED_DATABASE_URL: REMOTE, SEED_OWNER_ID: "real-owner-id", ...ALLOW_REMOTE };
    expect(await runSeedCli(["--yes"], env, deps)).toBe(0);
    expect(opened).toEqual([`remote:${REMOTE}`]);
    expect(closed).toEqual(["remote"]);
    expect(await tripOwners()).toEqual(["real-owner-id"]);
  });

  it.each([
    ["no owner at all", [], {}],
    ["a blank SEED_OWNER_ID", [], { SEED_OWNER_ID: "   " }],
    ["a blank --owner", ["--owner="], {}],
    ["a valueless --owner", ["--owner"], {}],
  ])(
    "refuses a remote seed with %s: nothing opened, nothing written",
    async (_name, argv, extra) => {
      const env = { SEED_DATABASE_URL: REMOTE, ...ALLOW_REMOTE, ...extra };
      await expectRefused(
        ["--yes", ...argv],
        env,
        "seeding a remote database needs an explicit owner (SEED_OWNER_ID or --owner)",
      );
    },
  );

  it("accepts the owner from --owner for a remote seed", async () => {
    const { deps, tripOwners } = await fakeDeps();
    const env = { SEED_DATABASE_URL: REMOTE, ...ALLOW_REMOTE };
    expect(await runSeedCli(["--yes", "--owner", "cli-owner-id"], env, deps)).toBe(0);
    expect(await tripOwners()).toEqual(["cli-owner-id"]);
  });

  it("never reads the app's DATABASE_URL as a target", async () => {
    const { deps, opened } = await fakeDeps();
    await runSeedCli(["--yes"], { DATABASE_URL: REMOTE }, deps);
    expect(opened).toEqual([`local:${DEFAULT_LOCAL_DIR}`]);
  });
});

describe("runSeedCli: refuses production and unsafe targets", () => {
  it.each([
    ["NODE_ENV is production", { NODE_ENV: "production" }],
    ["this is a Vercel runtime", { VERCEL: "1", SEED_DATABASE_URL: REMOTE }],
    [
      "SEED_DATABASE_URL points at the same database as DATABASE_URL",
      { DATABASE_URL: REMOTE, SEED_DATABASE_URL: REMOTE },
    ],
    ["SEED_DATABASE_URL is not a valid connection URL", { SEED_DATABASE_URL: "not a url" }],
  ])("%s: exit 1, nothing opened, nothing written", async (reason, env) => {
    await expectRefused(["--yes"], env, reason);
  });
});

describe("runSeedCli: failures", () => {
  it("reports an unexpected failure without its text (it could contain a connection string) and still closes", async () => {
    const closed: string[] = [];
    const logs: string[] = [];
    const deps: SeedCliDeps = {
      today: () => "2026-10-16",
      openLocal: async () => ({
        db: {
          insert: () => {
            throw new Error(`connect failed for ${REMOTE}`);
          },
        } as unknown as Db,
        close: async () => void closed.push("local"),
      }),
      openRemote: async () => {
        throw new Error("unused");
      },
      log: (line) => logs.push(line),
    };
    expect(await runSeedCli([], {}, deps)).toBe(1);
    expect(logs).toEqual(["db:seed failed"]);
    expect(closed).toEqual(["local"]);
  });

  it("reports a failure to open the database the same way", async () => {
    const logs: string[] = [];
    const deps: SeedCliDeps = {
      today: () => "2026-10-16",
      openLocal: async () => {
        throw new Error(`cannot open ${scratch}`);
      },
      openRemote: async () => {
        throw new Error("unused");
      },
      log: (line) => logs.push(line),
    };
    expect(await runSeedCli([], {}, deps)).toBe(1);
    expect(logs).toEqual(["db:seed failed"]);
  });
});

describe("openLocalDb (real on-disk PGlite)", () => {
  it("creates missing parent directories, migrates, and seeds; a second run changes nothing", async () => {
    const dir = join(scratch, "nested", "seed-db");
    const logs: string[] = [];
    const deps: SeedCliDeps = { ...realDeps, log: (line) => logs.push(line) };
    expect(await runSeedCli(["--pglite", dir], {}, deps)).toBe(0);

    const opened = await openLocalDb(dir);
    const snapshot = async () =>
      JSON.stringify(
        (await opened.db.select().from(schema.trips))
          .map((row) => ({ id: row.id, destination: row.destination }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
    const first = await snapshot();
    expect(JSON.parse(first).map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([
        sampleTripId(DEFAULT_OWNER_ID, "san-diego"),
        sampleTripId(DEFAULT_OWNER_ID, "lisbon"),
      ]),
    );
    await opened.close();

    expect(await runSeedCli(["--pglite", dir], {}, deps)).toBe(0);
    const again = await openLocalDb(dir);
    expect(
      await (async () =>
        JSON.stringify(
          (await again.db.select().from(schema.trips))
            .map((row) => ({ id: row.id, destination: row.destination }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        ))(),
    ).toBe(first);
    await again.close();
    expect(logs).toEqual([
      "seeded synthetic data: 2 trips and 11 staples for one owner",
      "seeded synthetic data: 2 trips and 11 staples for one owner",
    ]);
  });
});

describe("realDeps", () => {
  it("logs to the console", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    realDeps.log("hello");
    expect(log).toHaveBeenCalledWith("hello");
    log.mockRestore();
  });

  it("opens a remote database through the app's connection factory, and closing it is a no-op", async () => {
    const remote = await realDeps.openRemote(REMOTE);
    expect(remote.db).toEqual({ fakeDbFor: REMOTE });
    await expect(remote.close()).resolves.toBeUndefined();
  });

  it("opens local databases with openLocalDb", () => {
    expect(realDeps.openLocal).toBe(openLocalDb);
  });
});
