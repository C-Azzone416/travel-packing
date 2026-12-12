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
