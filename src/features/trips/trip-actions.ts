"use server";

import type { StapleRevision } from "@/domain/calc/staples";

// The trip screen's server actions (#16 on the real data layer). Every one goes through the owner-gated service:
// the owner comes from the session, the trip id from the URL is only a lookup key (another owner's id is
// NOT_FOUND), and the data layer's per-trip lock orders concurrent edits. Result -> UI mapping matches the
// dashboard's: UNAUTHENTICATED -> sign-in, FORBIDDEN -> access denied (redirects), anything else is a code.

import { redirect } from "next/navigation";
import type { Cube } from "@/domain/cubes";
import type { ItemEdit } from "@/domain/item-ops";
import type { Signals } from "@/domain/readiness";
import type { ThemeId } from "@/domain/themes";
import type { Staple, TripConfig, Scope } from "@/domain/trip";
import type { StaplesSetup } from "@/domain/staples-setup";
import type { LifecycleTrip } from "@/domain/trip-lifecycle";
import type { TravelMode, TripOrigin } from "@/domain/trip-route";
import type { TripStop } from "@/domain/trip-stops";
import type { WeatherAppliedChange } from "@/domain/weather/apply";
import { ACCESS_DENIED_PATH, SIGN_IN_PATH } from "@/server/auth/proxy-handler";
import type { DataContext } from "@/server/data/context";
import type { ErrorCode, Result } from "@/server/data/result";
import { getDataContext } from "@/server/data/runtime";
import * as service from "@/server/data/service";
import { toLifecycleTrip } from "@/server/trips/to-lifecycle";
import type { NewCustomItem, NewToiletryItem } from "./trips-source";
import type { WeatherSuggestionState } from "@/server/data/weather-store";

export type TripReadResult = { ok: true; trip: LifecycleTrip } | { ok: false; code: ErrorCode };
export type StaplesReadResult = { ok: true; staples: Staple[] } | { ok: false; code: ErrorCode };
export type HomeCityResult = { ok: true; home: TripOrigin | null } | { ok: false; code: ErrorCode };
export type StaplesSetupResult = ({ ok: true } & StaplesSetup) | { ok: false; code: ErrorCode };
export type TripCommandResult =
  | { ok: true; trip: LifecycleTrip; signals: Signals; staples?: Staple[] }
  | { ok: false; code: ErrorCode };
export type WeatherSuggestionsResult =
  { ok: true; suggestions: WeatherSuggestionState[] } | { ok: false; code: ErrorCode };
export type AcceptedWeatherDecision = WeatherAppliedChange & { ruleSignature: string };
export interface SkippedWeatherDecision {
  semanticId: string;
  ruleSignature: string;
}

const NO_SIGNALS: Signals = { promptBagPlacement: false, reviewPrompt: false };

type Failure = { ok: false; code: ErrorCode };

async function withContext<T>(
  work: (context: DataContext) => Promise<Result<T>>,
  done: (data: T) => { ok: true } & Record<string, unknown>,
): Promise<Failure | ({ ok: true } & Record<string, unknown>)> {
  const context = await getDataContext();
  if (!context) return { ok: false, code: "INTERNAL" };
  const result = await work(context);
  if (result.ok) return done(result.data);
  if (result.error.code === "UNAUTHENTICATED") redirect(SIGN_IN_PATH);
  if (result.error.code === "FORBIDDEN") redirect(ACCESS_DENIED_PATH);
  return { ok: false, code: result.error.code };
}

type Changed = Promise<Result<service.TripResult>>;

async function command(work: (context: DataContext) => Changed): Promise<TripCommandResult> {
  return withContext(work, (data) => ({
    ok: true as const,
    trip: toLifecycleTrip(data.trip),
    signals: data.signals ?? NO_SIGNALS,
    ...(data.staples ? { staples: data.staples } : {}),
  })) as Promise<TripCommandResult>;
}

export async function getTripAction(tripId: string): Promise<TripReadResult> {
  return withContext(
    (context) => service.getTrip(context, { tripId }),
    (trip) => ({ ok: true as const, trip: toLifecycleTrip(trip) }),
  ) as Promise<TripReadResult>;
}

export async function listStaplesAction(): Promise<StaplesReadResult> {
  return withContext(
    (context) => service.listStaplesForOwner(context),
    (staples) => ({ ok: true as const, staples }),
  ) as Promise<StaplesReadResult>;
}

/** The account's home city: the default "From" of a new trip (#390). Null when none is set. */
export async function getHomeCityAction(): Promise<HomeCityResult> {
  return withContext(
    (context) => service.getHomeCity(context),
    (home) => ({ ok: true as const, home }),
  ) as Promise<HomeCityResult>;
}

/** Create or update one staple. The server validates every field; changes apply to future trips only. */
export async function upsertStapleAction(
  staple: Staple,
  expected: StapleRevision | null,
): Promise<StaplesReadResult> {
  return withContext(
    (context) =>
      service.upsertStapleChecked(context, {
        expected,
        staple: {
          semanticId: staple.id,
          name: staple.name,
          category: staple.category,
          qty: staple.qty,
          cadence: staple.cadence,
          packLast: staple.packLast,
          ...(staple.groupId ? { groupId: staple.groupId } : {}),
          ...(staple.laundryHalves ? { laundryHalves: true } : {}),
          ...(staple.cube ? { cube: staple.cube } : {}),
        },
      }),
    (staples) => ({ ok: true as const, staples }),
  ) as Promise<StaplesReadResult>;
}

export async function removeStapleAction(
  semanticId: string,
  expected: StapleRevision | null,
): Promise<StaplesReadResult> {
  return withContext(
    (context) => service.removeStapleChecked(context, { semanticId, expected }),
    (staples) => ({ ok: true as const, staples }),
  ) as Promise<StaplesReadResult>;
}

const setupResult = (work: (context: DataContext) => Promise<Result<StaplesSetup>>) =>
  withContext(work, (setup) => ({ ok: true as const, ...setup })) as Promise<StaplesSetupResult>;

export async function getStaplesSetupAction(): Promise<StaplesSetupResult> {
  return setupResult((context) => service.getStaplesSetup(context));
}

export type StaplesSetupBaseline = ReadonlyArray<{
  readonly semanticId: string;
  readonly revision: Readonly<StapleRevision>;
}>;

export async function saveStaplesSetupAction(
  staples: Staple[],
  baseline: StaplesSetupBaseline,
): Promise<StaplesSetupResult> {
  return setupResult((context) =>
    service.saveStaplesSetup(context, {
      baseline,
      staples: staples.map((staple) => ({
        semanticId: staple.id,
        name: staple.name,
        category: staple.category,
        qty: staple.qty,
        cadence: staple.cadence,
        packLast: staple.packLast,
        ...(staple.groupId ? { groupId: staple.groupId } : {}),
        ...(staple.laundryHalves ? { laundryHalves: true } : {}),
        ...(staple.cube ? { cube: staple.cube } : {}),
      })),
    }),
  );
}

export async function skipStaplesSetupAction(): Promise<StaplesSetupResult> {
  return setupResult((context) => service.skipStaplesSetup(context));
}

export async function dismissStaplesReminderAction(): Promise<StaplesSetupResult> {
  return setupResult((context) => service.dismissStaplesReminder(context));
}

export async function setPackedAction(
  tripId: string,
  itemId: string,
  packed: number,
): Promise<TripCommandResult> {
  return command((context) => service.setPackedItem(context, { tripId, itemId, packed }));
}

/** "All in" and its Undo (#386): several packed counts, saved together or not at all. */
export async function setPackedManyAction(
  tripId: string,
  entries: readonly { itemId: string; packed: number }[],
): Promise<TripCommandResult> {
  return command((context) => service.setPackedItems(context, { tripId, entries }));
}

export async function togglePackedAction(
  tripId: string,
  itemId: string,
): Promise<TripCommandResult> {
  return command((context) => service.togglePackedItem(context, { tripId, itemId }));
}

export async function incrementPackedAction(
  tripId: string,
  itemId: string,
): Promise<TripCommandResult> {
  return command((context) => service.incrementPackedItem(context, { tripId, itemId }));
}

export async function decrementPackedAction(
  tripId: string,
  itemId: string,
): Promise<TripCommandResult> {
  return command((context) => service.decrementPackedItem(context, { tripId, itemId }));
}

export async function editItemAction(
  tripId: string,
  itemId: string,
  edit: ItemEdit,
  expected?: StapleRevision | null,
): Promise<TripCommandResult> {
  return command((context) =>
    service.editTripItem(context, {
      tripId,
      itemId,
      name: edit.name,
      qty: edit.qty,
      timing: edit.timing,
      scope: edit.scope,
      expected,
    }),
  );
}

export async function removeItemAction(
  tripId: string,
  itemId: string,
  scope: Scope,
  expected?: StapleRevision | null,
): Promise<TripCommandResult> {
  return command((context) =>
    service.removeItemFromTrip(context, { tripId, itemId, scope, expected }),
  );
}

/** Move one item to another cube (#385). Only the cube changes. */
export async function moveItemToCubeAction(
  tripId: string,
  itemId: string,
  cube: Cube,
): Promise<TripCommandResult> {
  return command((context) => service.moveItemInTrip(context, { tripId, itemId, cube }));
}

/** Flag or unflag a cube "Morning of" for this trip (#385). */
export async function setMorningOfAction(
  tripId: string,
  cube: Cube,
  on: boolean,
): Promise<TripCommandResult> {
  return command((context) => service.setTripMorningOf(context, { tripId, cube, on }));
}

export async function addToiletryItemAction(
  tripId: string,
  item: NewToiletryItem,
): Promise<TripCommandResult> {
  return command((context) =>
    service.addToiletryItemToTrip(context, {
      tripId,
      intentId: item.intentId,
      name: item.name,
      qty: item.qty,
      packLast: item.packLast,
      scope: item.scope,
    }),
  );
}

/** A refusal that carries why: the field names for INVALID_INPUT, or EXISTS when the trip already has the item. */
export type AddItemActionResult =
  | { ok: true; trip: LifecycleTrip; signals: Signals }
  | { ok: false; code: ErrorCode; reason?: string; fields?: string[] };

/** Add a custom item of any addable category to a trip (#147). Nothing is added twice: EXISTS comes back instead. */
export async function addItemAction(
  tripId: string,
  item: NewCustomItem,
): Promise<AddItemActionResult> {
  const context = await getDataContext();
  if (!context) return { ok: false, code: "INTERNAL" };
  const result = await service.addItemToTrip(context, {
    tripId,
    name: item.name,
    category: item.category,
    neededQty: item.neededQty,
    ...(item.cube ? { cube: item.cube } : {}),
  });
  if (result.ok) {
    return {
      ok: true,
      trip: toLifecycleTrip(result.data.trip),
      signals: result.data.signals ?? NO_SIGNALS,
    };
  }
  if (result.error.code === "UNAUTHENTICATED") redirect(SIGN_IN_PATH);
  if (result.error.code === "FORBIDDEN") redirect(ACCESS_DENIED_PATH);
  const { code, reason, fields } = result.error;
  return { ok: false, code, ...(reason ? { reason } : {}), ...(fields ? { fields } : {}) };
}

export type SaveAsListActionResult =
  | { ok: true; list: { id: string; name: string; itemCount: number } }
  | { ok: false; code: ErrorCode; reason?: string; fields?: string[] };

/** Save the chosen items of a trip as a new saved list (#169). NAME_TAKEN comes back as a reason, not an error page. */
export async function saveAsListAction(
  tripId: string,
  name: string,
  itemIds: string[],
): Promise<SaveAsListActionResult> {
  const context = await getDataContext();
  if (!context) return { ok: false, code: "INTERNAL" };
  const result = await service.saveTripAsList(context, { tripId, name, itemIds });
  if (result.ok) return { ok: true, list: result.data };
  if (result.error.code === "UNAUTHENTICATED") redirect(SIGN_IN_PATH);
  if (result.error.code === "FORBIDDEN") redirect(ACCESS_DENIED_PATH);
  const { code, reason, fields } = result.error;
  return { ok: false, code, ...(reason ? { reason } : {}), ...(fields ? { fields } : {}) };
}

export async function confirmBagPlacementAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.confirmToiletryBag(context, { tripId }));
}

export async function undoBagPlacementAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.undoToiletryBag(context, { tripId }));
}

export async function markReadyAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.markTripReady(context, { tripId }));
}

export async function markNotReadyAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.markTripNotReady(context, { tripId }));
}

export async function acceptWeatherAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.acceptTripWeather(context, { tripId }));
}

export async function skipWeatherAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.skipTripWeather(context, { tripId }));
}

export async function reviewWeatherAgainAction(tripId: string): Promise<TripCommandResult> {
  return command((context) => service.reviewTripWeatherAgain(context, { tripId }));
}

export async function setThemeAction(tripId: string, theme: ThemeId): Promise<TripCommandResult> {
  return command((context) => service.setTripTheme(context, { tripId, theme }));
}

/** Set or clear the stamp labels (#151): the typed text per slot, or null for automatic. The server validates every write. */
export async function setStampLabelsAction(
  tripId: string,
  slot1: string | null,
  slot2: string | null,
  changed?: readonly [boolean, boolean],
): Promise<TripCommandResult> {
  return command((context) =>
    service.setTripStampLabels(context, { tripId, slot1, slot2, changed }),
  );
}

export async function updatePreferencesAction(
  tripId: string,
  config: TripConfig,
  basedOn?: string,
): Promise<TripCommandResult> {
  return command((context) =>
    service.updateTripPreferences(context, { tripId, config, ...(basedOn ? { basedOn } : {}) }),
  );
}

/** Replace the trip's route. Only each stop's place id and its dates are sent; the server resolves the places. */
export async function setStopsAction(
  tripId: string,
  stops: TripStop[],
  basedOn?: string,
): Promise<TripCommandResult> {
  return withContext(
    (context) =>
      service.setTripStops(context, {
        tripId,
        ...(basedOn ? { basedOn } : {}),
        stops: stops.map((stop) => ({
          location: { id: stop.location.id },
          arrive: stop.arrive,
          leave: stop.leave,
        })),
      }),
    (trip) => ({ ok: true as const, trip: toLifecycleTrip(trip), signals: NO_SIGNALS }),
  ) as Promise<TripCommandResult>;
}

/** Change the trip's travel mode (Fly / Drive / Train or other). Owner-scoped; the origin and name are left alone. */
export async function setTravelModeAction(
  tripId: string,
  travelMode: TravelMode,
  basedOn?: string,
): Promise<TripCommandResult> {
  return withContext(
    (context) =>
      service.updateTripTravel(context, { tripId, travelMode, ...(basedOn ? { basedOn } : {}) }),
    (trip) => ({ ok: true as const, trip: toLifecycleTrip(trip), signals: NO_SIGNALS }),
  ) as Promise<TripCommandResult>;
}

export async function listWeatherSuggestionsAction(
  tripId: string,
): Promise<WeatherSuggestionsResult> {
  return withContext(
    (context) => service.listTripWeatherSuggestions(context, { tripId }),
    (suggestions) => ({ ok: true as const, suggestions }),
  ) as Promise<WeatherSuggestionsResult>;
}

export async function applyWeatherReviewAction(
  tripId: string,
  accepted: AcceptedWeatherDecision[],
  skipped: SkippedWeatherDecision[],
): Promise<TripCommandResult> {
  return command((context) =>
    service.applyTripWeatherReview(context, { tripId, accepted, skipped }),
  );
}
