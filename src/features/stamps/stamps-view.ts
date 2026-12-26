import { parseDate } from "@/domain/calc";
import { packedTotals } from "@/domain/readiness";
import { selectStamps, stampSlotForStop } from "@/domain/stamps";
import { type LifecycleTrip } from "@/domain/trip-lifecycle";
import { TRAVEL_MODE_CAPTION, routeTextShort, tripDisplayName } from "@/domain/trip-route";
import { daysBetween, type TripStop } from "@/domain/trip-stops";

export type StampStatus = "earned" | "upcoming" | "unknown";
export type StampFilter = "rolling" | "year" | "all";
export type StickerShape = "circle" | "rounded" | "squared";
export type StickerColour = "accent" | "dark2" | "good" | "info" | "goldDeep";

export interface StickerView {
  key: string;
  code: string;
  place: string;
  region: string;
  month: string;
  monthYear: string;
  completedCount: number;
  upcoming: boolean;
  status: StampStatus;
  shape: StickerShape;
  colour: StickerColour;
  tilt: number;
  tripId: string;
  accessibleName: string;
  /** The code comes from a later stop's own route stamp, which the label editor cannot change (#494). */
  codeFromRoute: boolean;
}

export interface PastTripView {
  id: string;
  code: string;
  stickerColour: StickerColour | null;
  name: string;
  monthYear: string;
  eyebrow: string;
  facts: string;
  packed: number;
  total: number;
}

export interface StampsTotals {
  trips: number;
  places: number;
  countries: number;
  nights: number;
}

export interface StampsView {
  filterLabel: string;
  stickers: StickerView[];
  pastTrips: PastTripView[];
  totals: StampsTotals;
  inked: number;
}

const SHAPES: readonly StickerShape[] = ["circle", "rounded", "squared"];
const COLOURS: readonly StickerColour[] = ["accent", "dark2", "good", "info", "goldDeep"];
const MONTH = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const MONTH_YEAR = new Intl.DateTimeFormat("en", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** FNV-1a over UTF-8, as fixed by the design build spec (#376 section 7). */
export function placeHash(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

const stickerKey = (countryCode: string, city: string) => `${countryCode}|${city}`.toLowerCase();

export function stickerLook(countryCode: string, city: string) {
  const key = stickerKey(countryCode, city);
  const hash = placeHash(key);
  return {
    key,
    hash,
    shape: SHAPES[hash % SHAPES.length],
    colour: COLOURS[Math.floor(hash / SHAPES.length) % COLOURS.length],
    tilt: ((hash >>> 8) % 9) - 4,
  } as const;
}

function dateOf(value: string): Date | null {
  return parseDate(value);
}

export function stampStatus(
  trip: Pick<LifecycleTrip, "start" | "end">,
  today: string,
): StampStatus {
  const start = dateOf(trip.start);
  const end = dateOf(trip.end);
  const now = dateOf(today);
  if (!start || !end || !now || end < start) return "unknown";
  return end < now ? "earned" : "upcoming";
}

function month(value: string): string {
  const date = dateOf(value);
  return date ? MONTH.format(date).toUpperCase() : "";
}

function monthYear(value: string): string {
  const date = dateOf(value);
  return date ? MONTH_YEAR.format(date) : "Date not set";
}

function compactMonthYear(value: string): string {
  const date = dateOf(value);
  if (!date) return "DATE NOT SET";
  return `${MONTH.format(date).toUpperCase()} ${String(date.getUTCFullYear()).slice(-2)}`;
}

function rollingStart(today: string): string | null {
  const date = dateOf(today);
  if (!date) return null;
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  return date.toISOString().slice(0, 10);
}

export function filterLabel(filter: StampFilter, today: string): string {
  if (filter === "rolling") return "Last 12 months";
  if (filter === "all") return "All time";
  return String(dateOf(today)?.getUTCFullYear() ?? new Date().getUTCFullYear());
}

/** Completed trips obey the filter. Upcoming trips remain visible when they are in range or later than today. */
export function tripMatchesFilter(
  trip: Pick<LifecycleTrip, "start" | "end">,
  filter: StampFilter,
  today: string,
): boolean {
  if (filter === "all") return true;
  const status = stampStatus(trip, today);
  if (status === "unknown") return false;
  const upcoming = status === "upcoming";
  if (upcoming && trip.start >= today) return true;
  if (filter === "year") {
    const year = dateOf(today)?.getUTCFullYear();
    return year !== undefined && dateOf(trip.start)?.getUTCFullYear() === year;
  }
  const start = rollingStart(today);
  return start !== null && trip.start >= start && trip.start <= today;
}

function stickerCode(trip: LifecycleTrip, stop: TripStop, index: number): string {
  const slot = stampSlotForStop(trip.stops, index);
  const override = slot === null ? null : (trip.stampLabels?.[slot] ?? null);
  return selectStamps([stop], [override, null])[0]?.label ?? "";
}

function placeKey(stop: TripStop): string {
  return stickerKey(stop.location.countryCode, stop.location.city);
}

function regionLabel(stop: TripStop): string {
  return (stop.location.region || stop.location.country).trim().toUpperCase();
}

export const UPCOMING_EYEBROW = "Upcoming · inks when you get home";

export function stampTripView(trip: LifecycleTrip, today: string): PastTripView {
  const first = trip.stops[0];
  const code = first ? stickerCode(trip, first, 0) : "";
  const stickerColour = first
    ? stickerLook(first.location.countryCode, first.location.city).colour
    : null;
  const totals = packedTotals(trip);
  const status = stampStatus(trip, today);
  const date = status === "unknown" ? "" : trip.start;
  const nights = Math.max(0, daysBetween(trip.start, trip.end));
  const facts = [
    monthYear(date),
    trip.travelMode ? TRAVEL_MODE_CAPTION[trip.travelMode] : "",
    routeTextShort(trip.origin, trip.stops),
    status === "unknown"
      ? ""
      : nights === 0
        ? "day trip"
        : nights === 1
          ? "1 night"
          : `${nights} nights`,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    id: trip.id,
    code,
    stickerColour,
    name: tripDisplayName(trip),
    monthYear: monthYear(date),
    eyebrow:
      status === "upcoming"
        ? UPCOMING_EYEBROW
        : [code, compactMonthYear(date)].filter(Boolean).join(" · "),
    facts,
    packed: totals.packed,
    total: totals.total,
  };
}

interface PlaceGroup {
  key: string;
  stop: TripStop;
  completed: Array<{ trip: LifecycleTrip; stopIndex: number }>;
  upcoming: Array<{ trip: LifecycleTrip; stopIndex: number }>;
  unknown: Array<{ trip: LifecycleTrip; stopIndex: number }>;
}

function groupVisits(
  matching: readonly LifecycleTrip[],
  today: string,
  wanted?: ReadonlySet<string>,
): Map<string, PlaceGroup> {
  const groups = new Map<string, PlaceGroup>();

  matching.forEach((trip) => {
    const status = stampStatus(trip, today);
    const seen = new Set<string>();
    trip.stops.forEach((stop, stopIndex) => {
      const key = placeKey(stop);
      if ((wanted && !wanted.has(key)) || seen.has(key)) return;
      seen.add(key);
      const group = groups.get(key) ?? { key, stop, completed: [], upcoming: [], unknown: [] };
      (status === "earned"
        ? group.completed
        : status === "upcoming"
          ? group.upcoming
          : group.unknown
      ).push({ trip, stopIndex });
      groups.set(key, group);
    });
  });

  return groups;
}

function stickerRow(group: PlaceGroup, today: string): { sticker: StickerView; order: string } {
  const complete = [...group.completed].sort((a, b) => b.trip.end.localeCompare(a.trip.end));
  const upcoming = [...group.upcoming].sort((a, b) => a.trip.start.localeCompare(b.trip.start));
  const chosen = complete[0] ?? upcoming[0] ?? group.unknown[0];
  const chosenStop = chosen.trip.stops[chosen.stopIndex] ?? group.stop;
  const status = stampStatus(chosen.trip, today);
  const date = status === "unknown" ? "" : chosen.trip.start;
  const look = stickerLook(chosenStop.location.countryCode, chosenStop.location.city);
  const count = complete.length;
  const isUpcoming = status === "upcoming";
  return {
    order: date,
    sticker: {
      key: group.key,
      code: stickerCode(chosen.trip, chosenStop, chosen.stopIndex),
      place: chosenStop.location.city,
      region: regionLabel(chosenStop),
      month: month(date),
      monthYear: monthYear(date),
      completedCount: count,
      upcoming: isUpcoming,
      status,
      shape: look.shape,
      colour: look.colour,
      tilt: look.tilt,
      tripId: chosen.trip.id,
      codeFromRoute: stampSlotForStop(chosen.trip.stops, chosen.stopIndex) === null,
      accessibleName:
        status === "unknown"
          ? `${chosenStop.location.city}, Date not set`
          : isUpcoming
            ? `${chosenStop.location.city}, ${monthYear(date)}, upcoming, not inked yet`
            : `${chosenStop.location.city}, ${monthYear(date)}, inked, ${count} ${count === 1 ? "trip" : "trips"}`,
    },
  };
}

/** Use the same visit history as Stamps, but only render the route's distinct places, in route order. */
export function routeStickers(
  trips: readonly LifecycleTrip[],
  today: string,
  stops: readonly TripStop[],
): StickerView[] {
  const keys = new Set<string>();
  for (const stop of stops) keys.add(placeKey(stop));
  const groups = groupVisits(trips, today, keys);
  const stickers: StickerView[] = [];
  for (const key of keys) {
    const group = groups.get(key);
    if (group) stickers.push(stickerRow(group, today).sticker);
  }
  return stickers;
}

/** One sticker per distinct place, plus xN for completed repeat visits. */
export function stampsView(
  trips: readonly LifecycleTrip[],
  today: string,
  filter: StampFilter,
): StampsView {
  const matching = trips.filter((trip) => tripMatchesFilter(trip, filter, today));
  const past = matching
    .filter((trip) => stampStatus(trip, today) === "earned")
    .sort((a, b) => b.end.localeCompare(a.end));
  const stickers = [...groupVisits(matching, today).values()]
    .map((group) => stickerRow(group, today))
    .sort((a, b) => {
      const rank = { earned: 0, upcoming: 1, unknown: 2 };
      if (a.sticker.status !== b.sticker.status)
        return rank[a.sticker.status] - rank[b.sticker.status];
      return b.order.localeCompare(a.order);
    })
    .map(({ sticker }) => sticker);

  const completedPlaces = new Set<string>();
  const countries = new Set<string>();
  for (const trip of past) {
    for (const stop of trip.stops) {
      completedPlaces.add(placeKey(stop));
      if (stop.location.countryCode.trim()) countries.add(stop.location.countryCode.toUpperCase());
    }
  }

  return {
    filterLabel: filterLabel(filter, today),
    stickers,
    pastTrips: past.map((trip) => stampTripView(trip, today)),
    totals: {
      trips: past.length,
      places: completedPlaces.size,
      countries: countries.size,
      nights: past.reduce((sum, trip) => sum + Math.max(0, daysBetween(trip.start, trip.end)), 0),
    },
    inked: stickers.filter((sticker) => sticker.status === "earned").length,
  };
}
