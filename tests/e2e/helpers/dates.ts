import { localToday } from "../../../src/lib/today";

// The e2e day math must use the SAME "today" as the app: the device-local calendar date (#362), not the UTC date. In a
// US evening the two differ by a day, which shifted every forecast window and failed the forecast specs locally (#369).
// Offsets are calendar days (not 86 400 000 ms), so a DST change cannot move the date either.

/** The local date `count` days from `now`, as YYYY-MM-DD (the app's localToday). */
export function inDays(count: number, now: Date = new Date()): string {
  return localToday(new Date(now.getFullYear(), now.getMonth(), now.getDate() + count));
}

/** The local day of the month `count` days from `now`. */
export function dayOfMonthIn(count: number, now: Date = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + count).getDate();
}
