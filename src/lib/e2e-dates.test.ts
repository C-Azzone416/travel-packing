import { describe, expect, it } from "vitest";
import { dayOfMonthIn, inDays } from "../../tests/e2e/helpers/dates";

// Vitest workers ignore process.env.TZ, so the zone is faked by a clock whose local parts differ from its UTC parts:
// a US evening, Dec 11 local while the UTC date is already Dec 12.
const usEvening = {
  getFullYear: () => 2026,
  getMonth: () => 11,
  getDate: () => 11,
  getTime: () => Date.UTC(2026, 11, 12, 0, 35),
  toISOString: () => "2026-12-12T00:35:00.000Z",
} as unknown as Date;

describe("e2e date helpers (#369)", () => {
  it("counts days from the LOCAL date, not the UTC date", () => {
    expect(inDays(0, usEvening)).toBe("2026-12-11");
    expect(inDays(3, usEvening)).toBe("2026-12-14");
  });

  it("rolls over month and year ends", () => {
    expect(inDays(21, usEvening)).toBe("2027-01-01");
  });

  it("gives the local day of the month", () => {
    expect(dayOfMonthIn(0, usEvening)).toBe(11);
    expect(dayOfMonthIn(21, usEvening)).toBe(1);
  });
});

// Real clocks in real zones (#615). The zone must be set when vitest STARTS (`npm run test:tz` runs this file once per zone);
// setting process.env.TZ inside a test does nothing to a worker. In any other zone these are skipped, except that the demanded
// zone (E2E_DATES_REQUIRE_TZ) must match, so the pin cannot silently turn into a no-op.
// West of UTC (Los Angeles) a local evening is already tomorrow in UTC. East of UTC (Auckland) local midnight is still
// YESTERDAY in UTC, which is what exposes a getUTC*() or toISOString() slip in the helpers (Los Angeles midnight is the same UTC day).
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const inLosAngeles = zone === "America/Los_Angeles";
const inAuckland = zone === "Pacific/Auckland";

describe("e2e date helpers in real non-UTC zones (#615)", () => {
  it.runIf(Boolean(process.env.E2E_DATES_REQUIRE_TZ))("is running in the demanded zone", () => {
    expect(zone).toBe(process.env.E2E_DATES_REQUIRE_TZ);
  });

  it.runIf(inLosAngeles)("uses the local date when the UTC date is already tomorrow", () => {
    const evening = new Date(2026, 11, 11, 18, 0); // 02:00 UTC on Dec 12
    expect(evening.toISOString().slice(0, 10)).toBe("2026-12-12");
    expect(inDays(0, evening)).toBe("2026-12-11");
    expect(dayOfMonthIn(0, evening)).toBe(11);
    expect(dayOfMonthIn(1, evening)).toBe(12);
  });

  it.runIf(inLosAngeles)(
    "counts calendar days across the spring-forward change (2027-03-14)",
    () => {
      const before = new Date(2027, 2, 13, 23, 30);
      expect(inDays(1, before)).toBe("2027-03-14");
      expect(inDays(2, before)).toBe("2027-03-15");
      expect(dayOfMonthIn(2, before)).toBe(15);
    },
  );

  it.runIf(inLosAngeles)("counts calendar days across the fall-back change (2027-11-07)", () => {
    const before = new Date(2027, 10, 6, 23, 30);
    expect(inDays(1, before)).toBe("2027-11-07");
    expect(inDays(2, before)).toBe("2027-11-08");
    expect(dayOfMonthIn(2, before)).toBe(8);
  });

  it.runIf(inAuckland)("keeps the local day when local midnight is the previous UTC day", () => {
    const morning = new Date(2026, 11, 11, 1, 0); // Dec 10, 12:00 UTC
    expect(morning.toISOString().slice(0, 10)).toBe("2026-12-10");
    expect(inDays(0, morning)).toBe("2026-12-11");
    expect(dayOfMonthIn(0, morning)).toBe(11);
    expect(dayOfMonthIn(21, morning)).toBe(1);
  });

  it.runIf(inAuckland)(
    "counts calendar days across both Auckland changes (2026-09-27, 2027-04-04)",
    () => {
      expect(inDays(1, new Date(2026, 8, 26, 12, 0))).toBe("2026-09-27");
      expect(dayOfMonthIn(2, new Date(2026, 8, 26, 12, 0))).toBe(28);
      expect(inDays(1, new Date(2027, 3, 3, 12, 0))).toBe("2027-04-04");
      expect(dayOfMonthIn(2, new Date(2027, 3, 3, 12, 0))).toBe(5);
    },
  );
});
