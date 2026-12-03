// Data-layer entry points. Each one: authorizes the owner from the session, validates its input, loads the
// owner's data, applies the pure domain logic, persists transactionally, and returns a typed Result.
// The owner id never comes from the caller.

import type { ZodType } from "zod";
import { calculateSuggestions, normalizeTripDates, tripDays } from "../../domain/calc";
import {
  acceptWeather,
  addCustomItem,
  addToiletryItem,
  editItem,
  moveItemToCube,
  recalculateSuggestions,
  removeTripItem,
  reviewWeatherAgain,
  setMorningOf,
  skipWeather,
  type ItemOpResult,
} from "../../domain/item-ops";
import {
  confirmBagPlacement,
  decrementPacked,
  incrementPacked,
  markNotReady,
  markReady,
  setPacked,
  setPackedMany,
  togglePacked,
  undoBagPlacement,
  type CommandResult,
  type Signals,
} from "../../domain/readiness";
import type { Staple } from "../../domain/trip";
import type { StaplesSetup } from "../../domain/staples-setup";
import { applyWeatherChanges } from "../../domain/weather/apply";
import {
  beginDraft,
  emptyLifecycleState,
  saveDraft,
  selectDraftLocation,
  setDraftConfig,
  setDraftSavedList,
  setDraftStops,
  startCopyDraft,
  startDraft,
  type LifecycleTrip,
  type SampleLocation,
  type TripDraft,
} from "../../domain/trip-lifecycle";
import { DEFAULT_THEME, type ThemeId } from "../../domain/themes";
import {
  routeLabel,
  tripDatesFromStops,
  validateStops,
  type TripStop,
} from "../../domain/trip-stops";
import { automaticStamps, normaliseStampLabel } from "../../domain/stamps";
import { and, eq, isNull } from "drizzle-orm";
import { restoreDeletedTrip, softDeleteTrip } from "../db/retention";
import * as schema from "../db/schema";
import { todayOf, type DataContext } from "./context";
import { fail, type Result } from "./result";
import { run, refuse, type OwnerScope } from "./run";
import * as inputs from "./schemas";
import { assertStapleRevision, listStaples, saveStaples } from "./staple-store";
import { toiletryReceipts } from "./toiletry-receipts";
import { curatedResolver } from "../locations/resolver";
import { round2 } from "../locations/open-meteo";
import type { Appearance } from "../../domain/appearance";
import { readAppearance, writeAppearance } from "./appearance-store";
import { readHomeCity, writeHomeCity } from "./home-store";
import { normalisePlace } from "./place-columns";
import { normaliseTripName, type TravelMode, type TripOrigin } from "../../domain/trip-route";
import {
  categoryCounts,
  findListItemDuplicate,
  listNameTaken,
  tripItemsFromList,
  type CategoryCount,
  type SavedListItem,
} from "../../domain/saved-lists";
import {
  createSavedList,
  deleteSavedList,
  getSavedList,
  listSavedListMetas,
  listSavedLists,
  updateSavedList,
} from "./saved-list-store";
import {
  insertTrip,
  loadTrip,
  loadTrips,
  lockTrip,
  saveTrip,
  saveTripAt,
  type StoredPlace,
  type StoredTrip,
} from "./trip-store";
import {
  listWeatherSuggestions,
  readWeatherSettings,
  writeWeatherSettings,
  writeWeatherSuggestion,
  type WeatherSettings,
  type WeatherSuggestionState,
} from "./weather-store";

export interface TripResult {
  staples?: Staple[];
  trip: StoredTrip;
  signals?: Signals;
}

/** Turn a domain rejection into a typed REJECTED error; return the new trip and signals otherwise. */
function unwrap<T>(result: CommandResult<T>): { trip: T; signals: Signals } {
  if (!result.ok) refuse(fail("REJECTED", { reason: result.reason }));
  return { trip: result.trip, signals: result.signals };
}

/** Turn a domain item-operation result into a mutation, or a typed NOT_FOUND / REJECTED error. */
function unwrapItemOp<T>(result: ItemOpResult<T>): { trip: T; staples: Staple[] } {
  if (!result.ok) {
    refuse(
      fail(result.reason === "ITEM_NOT_FOUND" ? "NOT_FOUND" : "REJECTED", {
        reason: result.reason,
      }),
    );
  }
  return { trip: result.trip, staples: result.staples };
}

async function mustLoad(scope: OwnerScope, tripId: string): Promise<StoredTrip> {
  const trip = await loadTrip(scope.db, scope.ownerId, tripId);
  if (!trip) refuse(fail("NOT_FOUND"));
  return trip;
}

interface Mutation {
  trip: StoredTrip;
  staples?: Staple[];
  signals?: Signals;
}

/**
 * Load one of the owner's live trips, apply a domain change, and persist trip (+ staples) atomically.
 * Another owner's trip id is indistinguishable from a missing one: NOT_FOUND.
 */
function mutateTrip<Input extends { tripId: string }>(
  context: DataContext,
  schema: ZodType<Input>,
  raw: unknown,
  apply: (trip: StoredTrip, input: Input, staples: Staple[]) => Mutation,
  guard?: (scope: OwnerScope, input: Input) => Promise<void>,
  receipt?: {
    committed: (scope: OwnerScope, input: Input) => Promise<boolean>;
    record: (scope: OwnerScope, input: Input) => Promise<void>;
  },
): Promise<Result<TripResult>> {
  return run(context, schema, raw, async (scope, input) =>
    scope.db.transaction(async (tx) => {
      const txScope: OwnerScope = { db: tx as OwnerScope["db"], ownerId: scope.ownerId };
      // Serialize edits to this trip (and to the owner's staples): see lockTrip.
      if (!(await lockTrip(txScope.db, txScope.ownerId, input.tripId))) refuse(fail("NOT_FOUND"));
      const current = await mustLoad(txScope, input.tripId);
      const staples = await listStaples(txScope.db, txScope.ownerId, { lock: true });
      await guard?.(txScope, input);
      // A Retry of a creation that already committed (#553): the current trip and Staples, no writes and no signals.
      if (await receipt?.committed(txScope, input)) return { trip: current, staples };
      const next = apply(current, input, staples);
      const savedAt = await saveTripAt(txScope.db, txScope.ownerId, next.trip);
      if (!savedAt) refuse(fail("NOT_FOUND"));
      // The caller's copy carries the time it was just saved, so a later change can say what it was based on (#203).
      next.trip = { ...next.trip, updatedAt: savedAt };
      if (next.staples && next.staples !== staples) {
        await saveStaples(txScope.db, txScope.ownerId, next.staples);
      }
      await receipt?.record(txScope, input);
      return {
        trip: next.trip,
        signals: next.signals,
        ...(next.staples && next.staples !== staples
          ? { staples: await listStaples(txScope.db, txScope.ownerId) }
          : {}),
      };
    }),
  );
}

// ---------------------------------------------------------------- reading

export function listTrips(context: DataContext): Promise<Result<StoredTrip[]>> {
  return run(context, inputs.none, {}, (scope) =>
    loadTrips(scope.db, scope.ownerId, { filter: "live" }),
  );
}

export function getTrip(context: DataContext, input: unknown): Promise<Result<StoredTrip>> {
  return run(context, inputs.tripOnly, input, (scope, { tripId }) => mustLoad(scope, tripId));
}

export function listStaplesForOwner(context: DataContext): Promise<Result<Staple[]>> {
  return run(context, inputs.none, {}, (scope) => listStaples(scope.db, scope.ownerId));
}

/** Setup state is independent from item count: completed/skipped may intentionally have no staples. */
export function getStaplesSetup(context: DataContext): Promise<Result<StaplesSetup>> {
  return run(context, inputs.none, {}, async (scope) => {
    const [owner] = await scope.db
      .select({
        state: schema.users.staplesSetupState,
        reminderDismissed: schema.users.staplesReminderDismissed,
      })
      .from(schema.users)
      .where(eq(schema.users.id, scope.ownerId))
      .limit(1);
    if (!owner) refuse(fail("NOT_FOUND"));
    return { ...owner, staples: await listStaples(scope.db, scope.ownerId) };
  });
}

// ---------------------------------------------------------------- packing progress

const progress =
  (step: (trip: StoredTrip, itemId: string) => CommandResult<StoredTrip>) =>
  (context: DataContext, input: unknown) =>
    mutateTrip(context, inputs.tripItem, input, (trip, { itemId }) => unwrap(step(trip, itemId)));

export const togglePackedItem = progress(togglePacked);
export const incrementPackedItem = progress(incrementPacked);
export const decrementPackedItem = progress(decrementPacked);

export function setPackedItem(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.setPackedInput, input, (trip, { itemId, packed }) =>
    unwrap(setPacked(trip, itemId, packed)),
  );
}

/** Several packed counts in one transaction ("All in" and Undo, #386): all are saved, or none. */
export function setPackedItems(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.setPackedManyInput, input, (trip, { entries }) =>
    unwrap(setPackedMany(trip, entries)),
  );
}

// ---------------------------------------------------------------- toiletry bag and Ready

const tripCommand =
  (step: (trip: StoredTrip) => CommandResult<StoredTrip>) =>
  (context: DataContext, input: unknown) =>
    mutateTrip(context, inputs.tripOnly, input, (trip) => unwrap(step(trip)));

export const confirmToiletryBag = tripCommand(confirmBagPlacement);
export const undoToiletryBag = tripCommand(undoBagPlacement);
export const markTripReady = tripCommand(markReady);
export const markTripNotReady = tripCommand(markNotReady);

// ---------------------------------------------------------------- item operations

async function guardRemember(
  scope: OwnerScope,
  input: { itemId: string; scope: string; expected?: Staple["revision"] | null },
) {
  if (input.scope === "remember")
    await assertStapleRevision(scope.db, scope.ownerId, input.itemId, input.expected!);
}

export function editTripItem(context: DataContext, input: unknown) {
  return mutateTrip(
    context,
    inputs.editItemInput,
    input,
    (trip, { itemId, ...edit }, staples) => unwrapItemOp(editItem(trip, staples, itemId, edit)),
    guardRemember,
  );
}

export function removeItemFromTrip(context: DataContext, input: unknown) {
  return mutateTrip(
    context,
    inputs.removeItemInput,
    input,
    (trip, { itemId, scope }, staples) =>
      unwrapItemOp(removeTripItem(trip, staples, itemId, scope)),
    guardRemember,
  );
}

export function addToiletryItemToTrip(context: DataContext, input: unknown) {
  return mutateTrip(
    context,
    inputs.addToiletryItemInput,
    input,
    (trip, request, staples) =>
      unwrapItemOp(
        addToiletryItem(trip, staples, {
          id: `toiletry-${crypto.randomUUID()}`,
          name: request.name,
          qty: request.qty,
          packLast: request.packLast,
          scope: request.scope,
        }),
      ),
    undefined,
    toiletryReceipts,
  );
}

/**
 * Add a custom item of any addable category to one of the owner's trips (#147). An item that is already there is
 * REJECTED with reason EXISTS (nothing is saved), a bad category or quantity is INVALID_INPUT with the field names,
 * and another owner's trip id is NOT_FOUND.
 */
export function addItemToTrip(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.addItemInput, input, (trip, request) => {
    const added = addCustomItem(trip, {
      id: `custom-${crypto.randomUUID()}`,
      name: request.name,
      category: request.category,
      neededQty: request.neededQty,
      ...(request.cube ? { cube: request.cube } : {}),
    });
    if (!added.ok) {
      const invalid: Record<string, string> = {
        EMPTY_NAME: "name",
        NAME_TOO_LONG: "name",
        INVALID_CATEGORY: "category",
        INVALID_QTY: "neededQty",
        INVALID_CUBE: "cube",
      };
      const field = invalid[added.reason];
      if (field) refuse(fail("INVALID_INPUT", { fields: [field] }));
      refuse(fail("REJECTED", { reason: added.reason }));
    }
    return { trip: added.trip };
  });
}

/** Move one item to another cube (#385). An unknown cube name is INVALID_INPUT; a missing item is NOT_FOUND. */
export function moveItemInTrip(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.moveItemToCubeInput, input, (trip, { itemId, cube }) => {
    const moved = moveItemToCube(trip, itemId, cube);
    if (!moved.ok) refuse(fail("NOT_FOUND", { reason: moved.reason }));
    return { trip: moved.trip };
  });
}

/** Flag or unflag a cube "Morning of" for one trip (#385). */
export function setTripMorningOf(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.setMorningOfInput, input, (trip, { cube, on }) => ({
    trip: setMorningOf(trip, cube, on),
  }));
}

/**
 * Change a trip's planning preferences and recalculate its suggestions (merge rules in item-ops.ts). `basedOn` is the trip's
 * `updatedAt` when the person reviewed the recalculation: if the trip was saved since, nothing is applied (STALE) and they review
 * again, so what is applied is what they saw (#203).
 */
export function updateTripPreferences(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.updatePreferencesInput, input, (trip, { config, basedOn }) => {
    if (basedOn !== undefined && basedOn !== trip.updatedAt) refuse(fail("STALE"));
    return { trip: recalculateSuggestions(trip, config, calculateSuggestions) };
  });
}

/** Compatibility write for the six legacy stored theme values retained after the #392 UI removal. */
export function setTripTheme(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.setThemeInput, input, (trip, { theme }) => ({
    trip: { ...trip, theme },
  }));
}

/**
 * Set or clear the owner's stamp labels for a trip (#151). Each slot is trimmed and upper-cased; blank, or the same as what
 * the slot would say automatically, is stored as null so the stamp keeps following the route. Anything that is not exactly
 * three of A-Z and 0-9, or a label for a second stamp the route does not have, is INVALID_INPUT naming `slot1` / `slot2`.
 */
export function setTripStampLabels(context: DataContext, input: unknown) {
  return mutateTrip(context, inputs.setStampLabelsInput, input, (trip, request) => {
    const automatic = automaticStamps(trip.stops);
    const fields: string[] = [];
    const stored = ([request.slot1, request.slot2] as const).map((raw, index) => {
      const slot = index === 0 ? "slot1" : "slot2";
      // An untouched slot keeps exactly what is stored, so saving one label never rewrites the other's override.
      if (request.changed?.[index] === false) return trip.stampLabels?.[index] ?? null;
      if (raw === null) return null;
      const label = normaliseStampLabel(raw);
      if (!label.ok || (index === 1 && label.label !== null && automatic.length < 2)) {
        fields.push(slot);
        return null;
      }
      return label.label === automatic[index]?.label ? null : label.label;
    });
    if (fields.length > 0) refuse(fail("INVALID_INPUT", { fields }));
    return { trip: { ...trip, stampLabels: [stored[0], stored[1]] } };
  });
}

// ---------------------------------------------------------------- weather (simulated)

const weather =
  (step: (trip: StoredTrip) => StoredTrip) => (context: DataContext, input: unknown) =>
    mutateTrip(context, inputs.tripOnly, input, (trip) => ({ trip: step(trip) }));

export const acceptTripWeather = weather(acceptWeather);
export const skipTripWeather = weather(skipWeather);
export const reviewTripWeatherAgain = weather(reviewWeatherAgain);

// ---------------------------------------------------------------- staples

/** Create/update using the exact revision captured by the reader, or null for a new row. */
export function upsertStapleChecked(
  context: DataContext,
  input: unknown,
): Promise<Result<Staple[]>> {
  return run(context, inputs.checkedStapleInput, input, async (scope, { staple, expected }) => {
    await assertStapleRevision(scope.db, scope.ownerId, staple.semanticId, expected);
    return upsertStapleInScope(scope, staple);
  });
}

function upsertStapleInScope(
  scope: OwnerScope,
  request: ReturnType<typeof inputs.stapleInput.parse>,
): Promise<Staple[]> {
  // One transaction, reading the owner's staples WITH a lock: the write below replaces the whole set (anything not in
  // the list is deleted), so two concurrent upserts of different staples must not both start from the same snapshot.
  return scope.db.transaction(async (tx) => {
    const db = tx as OwnerScope["db"];
    const current = await listStaples(db, scope.ownerId, { lock: true });
    const staple: Staple = {
      id: request.semanticId,
      name: request.name,
      category: request.category,
      qty: request.qty,
      cadence: request.cadence,
      packLast: request.packLast,
      ...(request.groupId ? { groupId: request.groupId } : {}),
      ...(request.laundryHalves ? { laundryHalves: true } : {}),
      ...(request.cube ? { cube: request.cube } : {}),
    };
    const exists = current.some((entry) => entry.id === staple.id);
    await saveStaples(
      db,
      scope.ownerId,
      exists
        ? current.map((entry) => (entry.id === staple.id ? staple : entry))
        : [...current, staple],
    );
    return listStaples(db, scope.ownerId);
  });
}

function fromSetupInput(request: {
  staples: Array<{
    semanticId: string;
    name: string;
    category: Staple["category"];
    qty: number;
    cadence: Staple["cadence"];
    packLast: boolean;
    groupId?: "toiletry-bag";
    laundryHalves?: boolean;
    cube?: Staple["cube"];
  }>;
}): Staple[] {
  return request.staples.map((entry) => ({
    id: entry.semanticId,
    name: entry.name,
    category: entry.category,
    qty: entry.qty,
    cadence: entry.cadence,
    packLast: entry.packLast,
    ...(entry.groupId ? { groupId: entry.groupId } : {}),
    ...(entry.laundryHalves ? { laundryHalves: true } : {}),
    ...(entry.cube ? { cube: entry.cube } : {}),
  }));
}

/** Replace the intended list and commit setup state in one owner-locked transaction. */
export function saveStaplesSetup(
  context: DataContext,
  input: unknown,
): Promise<Result<StaplesSetup>> {
  return run(context, inputs.saveStaplesSetupInput, input, (scope, request) =>
    scope.db.transaction(async (tx) => {
      const db = tx as OwnerScope["db"];
      await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, scope.ownerId))
        .for("update");
      const current = await listStaples(db, scope.ownerId, { lock: true });
      const baseline = new Map(request.baseline.map((entry) => [entry.semanticId, entry.revision]));
      if (
        current.length !== baseline.size ||
        current.some((entry) => {
          const expected = baseline.get(entry.id);
          return (
            !expected ||
            entry.revision?.rowId !== expected.rowId ||
            entry.revision.version !== expected.version
          );
        })
      )
        refuse(fail("STALE"));
      await saveStaples(db, scope.ownerId, fromSetupInput(request));
      await db
        .update(schema.users)
        .set({
          staplesSetupState: "completed",
          staplesReminderDismissed: false,
        })
        .where(eq(schema.users.id, scope.ownerId));
      return {
        state: "completed" as const,
        reminderDismissed: false,
        staples: await listStaples(db, scope.ownerId),
      };
    }),
  );
}

/** Skip records the lifecycle decision without inventing defaults or changing an existing list. */
export function skipStaplesSetup(context: DataContext): Promise<Result<StaplesSetup>> {
  return run(context, inputs.none, {}, async (scope) => {
    const [updated] = await scope.db
      .update(schema.users)
      .set({
        staplesSetupState: "skipped",
        staplesReminderDismissed: false,
      })
      .where(
        and(eq(schema.users.id, scope.ownerId), eq(schema.users.staplesSetupState, "incomplete")),
      )
      .returning({
        state: schema.users.staplesSetupState,
        reminderDismissed: schema.users.staplesReminderDismissed,
      });
    const [owner] = updated
      ? [updated]
      : await scope.db
          .select({
            state: schema.users.staplesSetupState,
            reminderDismissed: schema.users.staplesReminderDismissed,
          })
          .from(schema.users)
          .where(eq(schema.users.id, scope.ownerId))
          .limit(1);
    if (!owner) refuse(fail("NOT_FOUND"));
    return {
      state: owner.state,
      reminderDismissed: owner.reminderDismissed,
      staples: await listStaples(scope.db, scope.ownerId),
    };
  });
}

/** Dismiss only the dashboard reminder; setup state and staples remain unchanged. */
export function dismissStaplesReminder(context: DataContext): Promise<Result<StaplesSetup>> {
  return run(context, inputs.none, {}, async (scope) => {
    await scope.db
      .update(schema.users)
      .set({ staplesReminderDismissed: true })
      .where(eq(schema.users.id, scope.ownerId));
    const [owner] = await scope.db
      .select({ state: schema.users.staplesSetupState })
      .from(schema.users)
      .where(eq(schema.users.id, scope.ownerId))
      .limit(1);
    if (!owner) refuse(fail("NOT_FOUND"));
    return {
      state: owner.state,
      reminderDismissed: true,
      staples: await listStaples(scope.db, scope.ownerId),
    };
  });
}

/** A stale delete (including a repeated delete) conflicts instead of deleting a newer row. */
export function removeStapleChecked(
  context: DataContext,
  input: unknown,
): Promise<Result<Staple[]>> {
  return run(context, inputs.checkedStapleOnly, input, async (scope, { semanticId, expected }) => {
    await assertStapleRevision(scope.db, scope.ownerId, semanticId, expected);
    return removeStapleInScope(scope, semanticId);
  });
}

function removeStapleInScope(scope: OwnerScope, semanticId: string): Promise<Staple[]> {
  return scope.db.transaction(async (tx) => {
    const db = tx as OwnerScope["db"];
    const current = await listStaples(db, scope.ownerId, { lock: true });
    await saveStaples(
      db,
      scope.ownerId,
      current.filter((entry) => entry.id !== semanticId),
    );
    return listStaples(db, scope.ownerId);
  });
}

// ---------------------------------------------------------------- trip lifecycle

/** Lifecycle domain trips carry a SampleLocation; storage keeps its id and label next to the destination. */
function toStoredTrip(trip: LifecycleTrip): StoredTrip {
  const { location, ...rest } = trip;
  return {
    ...rest,
    locationId: location?.id ?? null,
    locationLabel: location?.label ?? null,
    place: location ? toStoredPlace(location) : null,
    deletedAt: null,
  };
}

const orNull = (value: string): string | null => (value === "" ? null : value);

/**
 * The structured place stored next to a trip's destination (#47). Coordinates exist only for a provider place
 * and are rounded here again, so even a resolver that returned more precision could never store it.
 */
function stopPlace(location: SampleLocation): StoredPlace {
  return toStoredPlace(location);
}

function toStoredPlace(location: SampleLocation): StoredPlace {
  const fromProvider = location.provider !== undefined && location.providerPlaceId !== undefined;
  const hasCoordinates =
    fromProvider && location.latitude !== undefined && location.longitude !== undefined;
  return {
    provider: fromProvider ? (location.provider ?? null) : null,
    placeId: fromProvider ? (location.providerPlaceId ?? null) : null,
    region: orNull(location.region),
    country: orNull(location.country),
    countryCode: orNull(location.countryCode),
    latitude: hasCoordinates ? round2(location.latitude as number) : null,
    longitude: hasCoordinates ? round2(location.longitude as number) : null,
    timezone: fromProvider ? (location.timezone ?? null) : null,
  };
}

/**
 * Turn the place id the browser sent into the canonical place, server-side. Only the id is trusted: the city,
 * region, coordinates and timezone that get stored come from the resolver, never from the request. An id nobody
 * recognizes is INVALID_INPUT; a lookup that is down is UNAVAILABLE and nothing is saved.
 */
async function resolveLocation(context: DataContext, id: string): Promise<SampleLocation> {
  let found: SampleLocation | null;
  try {
    found = await (context.resolveLocation ?? curatedResolver)(id);
  } catch {
    refuse(fail("UNAVAILABLE"));
  }
  // Unknown id, or a resolved place outside the stored bounds (checked only; the provider fields are kept).
  if (!found || !inputs.sampleLocation.safeParse(found).success) {
    refuse(fail("INVALID_INPUT", { fields: ["location"] }));
  }
  return found;
}

/** Normalized, valid dates or a typed INVALID_INPUT (a return before departure becomes departure). */
function validDates(start: string, end: string): { start: string; end: string } {
  const dates = normalizeTripDates(start, end);
  if (!dates.valid) refuse(fail("INVALID_INPUT", { fields: ["start", "end"] }));
  return { start: dates.start, end: dates.end };
}

/** Save a draft through the domain (every place confirmed, dates valid, fresh snapshot) and persist it. */
async function saveNewTrip(
  scope: OwnerScope,
  context: DataContext,
  draft: TripDraft,
  travel: TravelRequest,
  inheritedMode: TravelMode | null = null,
  compatibilityTheme: ThemeId = DEFAULT_THEME,
): Promise<StoredTrip> {
  const trip = await withTravel(
    scope,
    context,
    await buildNewTrip(scope, context, draft, compatibilityTheme),
    travel,
    inheritedMode,
  );
  await insertTrip(scope.db, scope.ownerId, trip);
  return (await loadTrip(scope.db, scope.ownerId, trip.id)) ?? refuse(fail("INTERNAL"));
}

interface TravelRequest {
  origin?: { id: string } | null;
  travelMode?: TravelMode | null;
  name?: string | null;
}

/**
 * The origin of a new trip (#379): the place the browser named (resolved server-side), nothing when it sent null, and the
 * account's home city when it sent nothing. The trip keeps its own copy: changing home later never moves an existing trip.
 */
async function resolveOrigin(
  scope: OwnerScope,
  context: DataContext,
  origin: TravelRequest["origin"],
): Promise<TripOrigin | null> {
  if (origin === null) return null;
  if (origin === undefined) return readHomeCity(scope.db, scope.ownerId);
  return normalisePlace(await resolveLocation(context, origin.id));
}

/** A new trip's origin, travel mode and name. `inheritedMode` is what a copy takes from its source when none is given. */
async function withTravel(
  scope: OwnerScope,
  context: DataContext,
  trip: StoredTrip,
  travel: TravelRequest,
  inheritedMode: TravelMode | null,
): Promise<StoredTrip> {
  return {
    ...trip,
    origin: await resolveOrigin(scope, context, travel.origin),
    travelMode: travel.travelMode === undefined ? inheritedMode : travel.travelMode,
    name: normaliseTripName(travel.name),
  };
}

/** Build a fresh stored snapshot without inserting it, for atomic compound creates. */
async function buildNewTrip(
  scope: OwnerScope,
  context: DataContext,
  draft: TripDraft,
  compatibilityTheme: ThemeId = DEFAULT_THEME,
): Promise<StoredTrip> {
  const staples = await listStaples(scope.db, scope.ownerId);
  // A saved list replaces staples and recommendations (#170). It is looked up by this owner: another owner's list, or
  // one that is gone, is NOT_FOUND exactly like a missing one, and an empty list has nothing to start a trip from.
  const list = draft.savedListId
    ? await getSavedList(scope.db, scope.ownerId, draft.savedListId)
    : null;
  if (list && list.items.length === 0) refuse(fail("INVALID_INPUT", { fields: ["savedListId"] }));
  const saved = saveDraft(
    beginDraft(emptyLifecycleState(), draft),
    staples,
    { newId: () => crypto.randomUUID(), today: todayOf(context) },
    list ? tripItemsFromList(list) : undefined,
    compatibilityTheme,
  );
  if (!saved.ok) refuse(fail("INVALID_INPUT", { fields: ["location", "start", "end"] }));
  return toStoredTrip(saved.trip);
}

/**
 * The stops the browser named, with each place resolved server-side (the same place id is looked up once) and the
 * route checked. Resolution happens before the trip write, but the owner-identity transaction intentionally remains open
 * around the whole authorized operation so account deletion cannot race an old request into a reused provider identity.
 */
async function resolveStops(
  context: DataContext,
  named: readonly { location: { id: string }; arrive: string; leave: string }[],
): Promise<TripStop[]> {
  const places = new Map<string, SampleLocation>();
  for (const { location } of named) {
    if (!places.has(location.id))
      places.set(location.id, await resolveLocation(context, location.id));
  }
  const stops = named.map((stop): TripStop => ({
    location: { ...(places.get(stop.location.id) as SampleLocation) },
    arrive: stop.arrive,
    leave: stop.leave,
  }));
  if (!validateStops(stops).ok) refuse(fail("INVALID_INPUT", { fields: ["stops"] }));
  return stops;
}

/** The single-destination form as a draft: one place, dates normalized as before. */
async function singleStopDraft(
  context: DataContext,
  request: { location?: { id: string }; start?: string; end?: string },
  begin: (start: string, end: string) => TripDraft,
): Promise<TripDraft> {
  const dates = validDates(request.start as string, request.end as string);
  const location = await resolveLocation(context, (request.location as { id: string }).id);
  return selectDraftLocation(begin(dates.start, dates.end), location);
}

/** Create a trip from a confirmed location (or an ordered list of stops), dates, and preferences. */
export function createTrip(context: DataContext, input: unknown): Promise<Result<StoredTrip>> {
  return run(context, inputs.createTripInput, input, async (scope, request) => {
    const begin = (start: string, end: string) => startDraft(request.config, start, end);
    const draft = request.stops
      ? setDraftStops(
          begin(request.stops[0].arrive, request.stops[0].leave),
          await resolveStops(context, request.stops),
        )
      : await singleStopDraft(context, request, begin);
    return saveNewTrip(
      scope,
      context,
      request.savedListId ? setDraftSavedList(draft, request.savedListId) : draft,
      request,
      null,
      request.theme ?? DEFAULT_THEME,
    );
  });
}

/**
 * Copy one of the owner's live trips: preferences only; a new location (or stops) and dates; every check, bag
 * placement, and Ready state starts clear; `copied_from` records the source. The source is looked up by owner, so
 * another owner's trip is NOT_FOUND and can never be referenced.
 */
export function copyTrip(context: DataContext, input: unknown): Promise<Result<StoredTrip>> {
  return run(context, inputs.copyTripInput, input, async (scope, request) => {
    const source = await mustLoad(scope, request.sourceId);
    // The single-destination form chooses its place and dates anew, whatever route the source had.
    const lifecycleSource: LifecycleTrip = { ...source, location: null, stops: [] };
    const begin = (start: string, end: string) => startCopyDraft(lifecycleSource, start, end);
    const draft = request.stops
      ? setDraftStops(
          begin(request.stops[0].arrive, request.stops[0].leave),
          await resolveStops(context, request.stops),
        )
      : await singleStopDraft(context, request, begin);
    const configured = request.config ? setDraftConfig(draft, request.config) : draft;
    return saveNewTrip(
      scope,
      context,
      configured,
      request,
      source.travelMode ?? null,
      request.theme ?? source.theme,
    );
  });
}

/** Create/copy the trip and apply the Shape-the-list weather rows in one transaction. */
export function createTripWithWeatherReview(
  context: DataContext,
  input: unknown,
): Promise<Result<StoredTrip>> {
  return run(context, inputs.createTripWithWeatherInput, input, async (scope, request) => {
    const copied =
      request.mode === "copy" ? await mustLoad(scope, request.sourceId as string) : null;
    const begin = (start: string, end: string) =>
      copied
        ? startCopyDraft({ ...copied, location: null, stops: [] }, start, end)
        : startDraft(request.config, start, end);
    let draft = request.stops
      ? setDraftStops(
          begin(request.stops[0].arrive, request.stops.at(-1)?.leave ?? request.stops[0].leave),
          await resolveStops(context, request.stops),
        )
      : await singleStopDraft(context, request, begin);
    draft = setDraftConfig(draft, request.config);

    return scope.db.transaction(async (tx) => {
      const txScope: OwnerScope = { db: tx as OwnerScope["db"], ownerId: scope.ownerId };
      const base = await buildNewTrip(
        txScope,
        context,
        draft,
        request.theme ?? copied?.theme ?? DEFAULT_THEME,
      );
      const trip = applyWeatherChanges(
        await withTravel(txScope, context, base, request, copied?.travelMode ?? null),
        request.accepted,
      );
      await insertTrip(txScope.db, txScope.ownerId, trip);
      for (const decision of request.accepted) {
        await writeWeatherSuggestion(txScope.db, txScope.ownerId, trip.id, {
          semanticId: decision.semanticId,
          status: "accepted",
          ruleSignature: decision.ruleSignature,
        });
      }
      return (await loadTrip(txScope.db, txScope.ownerId, trip.id)) ?? refuse(fail("INTERNAL"));
    });
  });
}

/**
 * Replace a saved trip's stops. Trip start and end follow the stops, the day counts are recomputed, and the
 * calculated items are recalculated from the trip's own preferences (as a preference change does). The title
 * (`destination`) is left alone unless it still equals the old route, in which case it follows the new route.
 */
export function setTripStops(context: DataContext, input: unknown) {
  return run(context, inputs.setStopsInput, input, async (scope, request) => {
    const stops = await resolveStops(context, request.stops);
    return scope.db.transaction(async (tx) => {
      const txScope: OwnerScope = { db: tx as OwnerScope["db"], ownerId: scope.ownerId };
      if (!(await lockTrip(txScope.db, txScope.ownerId, request.tripId))) refuse(fail("NOT_FOUND"));
      const current = await mustLoad(txScope, request.tripId);
      if (request.basedOn !== undefined && request.basedOn !== current.updatedAt)
        refuse(fail("STALE"));
      const { start, end } = tripDatesFromStops(stops);
      const moved = recalculateSuggestions(
        { ...current, stops, start, end },
        current.config,
        calculateSuggestions,
      );
      const next: StoredTrip = {
        ...moved,
        // days and dailyDays come from the recalculation (dailyDays follows the return outfit, #205).
        days: tripDays(start, end),
        destination:
          current.destination === routeLabel(current.stops)
            ? routeLabel(stops)
            : current.destination,
        place: stopPlace(stops[0].location),
        locationId: stops[0].location.id,
        locationLabel: stops[0].location.label,
        // The owner's text survives a route edit, except slot 2 when the route no longer has a second stamp (#151).
        stampLabels: [
          current.stampLabels?.[0] ?? null,
          automaticStamps(stops).length < 2 ? null : (current.stampLabels?.[1] ?? null),
        ],
      };
      if (!(await saveTrip(txScope.db, txScope.ownerId, next))) refuse(fail("NOT_FOUND"));
      return mustLoad(txScope, request.tripId);
    });
  });
}

/**
 * Change a saved trip's origin, travel mode and/or name (#379). A field left out is unchanged; null clears it (no origin, no
 * mode, no name: the stops are shown). The origin is a place id resolved server-side. Another owner's trip is NOT_FOUND.
 */
export function updateTripTravel(context: DataContext, input: unknown) {
  return run(context, inputs.updateTripTravelInput, input, async (scope, request) => {
    const origin =
      request.origin === undefined || request.origin === null
        ? request.origin
        : normalisePlace(await resolveLocation(context, request.origin.id));
    return scope.db.transaction(async (tx) => {
      const txScope: OwnerScope = { db: tx as OwnerScope["db"], ownerId: scope.ownerId };
      if (!(await lockTrip(txScope.db, txScope.ownerId, request.tripId))) refuse(fail("NOT_FOUND"));
      const current = await mustLoad(txScope, request.tripId);
      if (request.basedOn !== undefined && request.basedOn !== current.updatedAt)
        refuse(fail("STALE"));
      const next: StoredTrip = {
        ...current,
        ...(origin === undefined ? {} : { origin }),
        ...(request.travelMode === undefined ? {} : { travelMode: request.travelMode }),
        ...(request.name === undefined ? {} : { name: normaliseTripName(request.name) }),
      };
      if (!(await saveTrip(txScope.db, txScope.ownerId, next))) refuse(fail("NOT_FOUND"));
      return mustLoad(txScope, request.tripId);
    });
  });
}

async function setArchived(
  scope: OwnerScope,
  tripId: string,
  archived: boolean,
): Promise<StoredTrip> {
  const updated = await scope.db
    .update(schema.trips)
    .set({ archived, updatedAt: new Date() })
    .where(
      and(
        eq(schema.trips.id, tripId),
        eq(schema.trips.ownerId, scope.ownerId),
        isNull(schema.trips.deletedAt),
      ),
    )
    .returning({ id: schema.trips.id });
  if (updated.length === 0) refuse(fail("NOT_FOUND"));
  return mustLoad(scope, tripId);
}

/** Manual flag, independent of Ready and of the dates. */
export function archiveTrip(context: DataContext, input: unknown): Promise<Result<StoredTrip>> {
  return run(context, inputs.tripOnly, input, (scope, { tripId }) =>
    setArchived(scope, tripId, true),
  );
}

/** Clear the archive flag (a future trip returns to Upcoming; a past one stays past by date). */
export function restoreArchivedTrip(
  context: DataContext,
  input: unknown,
): Promise<Result<StoredTrip>> {
  return run(context, inputs.tripOnly, input, (scope, { tripId }) =>
    setArchived(scope, tripId, false),
  );
}

/** Recoverable delete: the trip moves to Recently deleted (nothing is purged here; that policy is #28). */
export function removeTrip(
  context: DataContext,
  input: unknown,
): Promise<Result<{ tripId: string }>> {
  return run(context, inputs.tripOnly, input, async (scope, { tripId }) => {
    if (!(await softDeleteTrip(scope.db, scope.ownerId, tripId, context.now())))
      refuse(fail("NOT_FOUND"));
    return { tripId };
  });
}

/** Undo a remove: the exact trip comes back. A trip that is not deleted (or not yours) is NOT_FOUND. */
export function undoRemoveTrip(context: DataContext, input: unknown): Promise<Result<StoredTrip>> {
  return run(context, inputs.tripOnly, input, async (scope, { tripId }) => {
    if (!(await restoreDeletedTrip(scope.db, scope.ownerId, tripId))) refuse(fail("NOT_FOUND"));
    return mustLoad(scope, tripId);
  });
}

export function listRecentlyDeletedTrips(context: DataContext): Promise<Result<StoredTrip[]>> {
  return run(context, inputs.none, {}, (scope) =>
    loadTrips(scope.db, scope.ownerId, { filter: "deleted" }),
  );
}

// ---------------------------------------------------------------- appearance (colour theme)

export function getAppearance(context: DataContext): Promise<Result<Appearance>> {
  return run(context, inputs.none, {}, (scope) => readAppearance(scope.db, scope.ownerId));
}

/** Save the person's explicit theme choice. Only the four known ids are accepted. */
export function updateAppearance(
  context: DataContext,
  input: unknown,
): Promise<Result<Appearance>> {
  return run(context, inputs.appearanceInput, input, (scope, { appearance }) =>
    writeAppearance(scope.db, scope.ownerId, appearance),
  );
}

// ---------------------------------------------------------------- home city (#379)

/** The account's home city (the default "From" for new trips), or null. Owner-only; never logged. */
export function getHomeCity(context: DataContext): Promise<Result<TripOrigin | null>> {
  return run(context, inputs.none, {}, (scope) => readHomeCity(scope.db, scope.ownerId));
}

/** Set the one home city from a place id (resolved server-side), or clear it with `location: null`. Trips already made keep their own origin. */
export function setHomeCity(
  context: DataContext,
  input: unknown,
): Promise<Result<TripOrigin | null>> {
  return run(context, inputs.setHomeCityInput, input, async (scope, { location }) =>
    writeHomeCity(
      scope.db,
      scope.ownerId,
      location ? await resolveLocation(context, location.id) : null,
    ),
  );
}

export function clearHomeCity(context: DataContext): Promise<Result<TripOrigin | null>> {
  return run(context, inputs.none, {}, (scope) => writeHomeCity(scope.db, scope.ownerId, null));
}

// ---------------------------------------------------------------- weather settings and suggestion status

export function getWeatherSettings(context: DataContext): Promise<Result<WeatherSettings>> {
  return run(context, inputs.none, {}, (scope) => readWeatherSettings(scope.db, scope.ownerId));
}

/** Change the weather opt-in and/or the temperature unit. Fields left out keep their value. */
export function updateWeatherSettings(
  context: DataContext,
  input: unknown,
): Promise<Result<WeatherSettings>> {
  return run(context, inputs.weatherSettingsInput, input, (scope, change) =>
    writeWeatherSettings(scope.db, scope.ownerId, change),
  );
}

/** The status of each weather suggestion on one of the owner's trips. */
export function listTripWeatherSuggestions(
  context: DataContext,
  input: unknown,
): Promise<Result<WeatherSuggestionState[]>> {
  return run(context, inputs.tripWeatherSuggestions, input, async (scope, { tripId }) => {
    await mustLoad(scope, tripId);
    return listWeatherSuggestions(scope.db, scope.ownerId, tripId);
  });
}

/** Record one suggestion's status and rule signature on one of the owner's trips (NOT_FOUND for anyone else's). */
export function setTripWeatherSuggestion(
  context: DataContext,
  input: unknown,
): Promise<Result<WeatherSuggestionState[]>> {
  return run(context, inputs.weatherSuggestionInput, input, async (scope, request) => {
    const { tripId, ...state } = request;
    if (!(await writeWeatherSuggestion(scope.db, scope.ownerId, tripId, state))) {
      refuse(fail("NOT_FOUND"));
    }
    return listWeatherSuggestions(scope.db, scope.ownerId, tripId);
  });
}

/**
 * Apply the checked review rows and persist checked/skipped rule signatures in one owner-scoped transaction.
 * The request contains recommendation decisions, never raw weather observations.
 */
export function applyTripWeatherReview(
  context: DataContext,
  input: unknown,
): Promise<Result<TripResult>> {
  return run(context, inputs.weatherReviewInput, input, async (scope, request) =>
    scope.db.transaction(async (tx) => {
      const txScope: OwnerScope = { db: tx as OwnerScope["db"], ownerId: scope.ownerId };
      if (!(await lockTrip(txScope.db, txScope.ownerId, request.tripId))) refuse(fail("NOT_FOUND"));
      const current = await mustLoad(txScope, request.tripId);
      const trip = applyWeatherChanges(current, request.accepted);
      if (trip !== current && !(await saveTrip(txScope.db, txScope.ownerId, trip))) {
        refuse(fail("NOT_FOUND"));
      }
      for (const decision of request.accepted) {
        await writeWeatherSuggestion(txScope.db, txScope.ownerId, request.tripId, {
          semanticId: decision.semanticId,
          status: "accepted",
          ruleSignature: decision.ruleSignature,
        });
      }
      for (const decision of request.skipped) {
        await writeWeatherSuggestion(txScope.db, txScope.ownerId, request.tripId, {
          semanticId: decision.semanticId,
          status: "skipped",
          ruleSignature: decision.ruleSignature,
        });
      }
      return { trip };
    }),
  );
}

// ---------------------------------------------------------------- saved lists management (#167)
// Lists are created from a trip's packing screen (a later mission); here the owner reads, renames, edits and deletes them.
// Every call is owner-scoped: another owner's list is NOT_FOUND, exactly like a missing one. Trips are never touched.

export interface SavedListSummary {
  id: string;
  name: string;
  itemCount: number;
  /** ISO timestamp of the last change. */
  updatedAt: string;
  categories: CategoryCount[];
}

export interface SavedListDetail {
  id: string;
  name: string;
  updatedAt: string;
  items: SavedListItem[];
}

/** The owner's lists, newest change first: name, item count, when it changed and what it holds. */
export function listSavedListSummaries(context: DataContext): Promise<Result<SavedListSummary[]>> {
  return run(context, inputs.none, {}, async (scope) => {
    const [metas, lists] = await Promise.all([
      listSavedListMetas(scope.db, scope.ownerId),
      listSavedLists(scope.db, scope.ownerId),
    ]);
    const byId = new Map(lists.map((list) => [list.id, list]));
    return metas.map((meta) => {
      const items = byId.get(meta.id)?.items ?? [];
      return { ...meta, itemCount: items.length, categories: categoryCounts(items) };
    });
  });
}

async function loadDetail(scope: OwnerScope, listId: string): Promise<SavedListDetail> {
  const metas = await listSavedListMetas(scope.db, scope.ownerId);
  const meta = metas.find((entry) => entry.id === listId);
  if (!meta) refuse(fail("NOT_FOUND"));
  const list = await getSavedList(scope.db, scope.ownerId, listId);
  return { id: list.id, name: list.name, updatedAt: meta.updatedAt, items: list.items };
}

export function getSavedListDetail(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListDetail>> {
  return run(context, inputs.savedListOnly, input, (scope, { listId }) =>
    loadDetail(scope, listId),
  );
}

/** Rename a list. Names are unique per owner once normalised (case, accents, spaces): REJECTED with NAME_TAKEN. */
export function renameSavedList(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListDetail>> {
  return run(context, inputs.renameSavedListInput, input, async (scope, { listId, name }) => {
    const detail = await loadDetail(scope, listId);
    const others = await listSavedLists(scope.db, scope.ownerId);
    if (listNameTaken(others, name, listId)) refuse(fail("REJECTED", { reason: "NAME_TAKEN" }));
    await updateSavedList(scope.db, scope.ownerId, listId, { name, items: detail.items });
    return loadDetail(scope, listId);
  });
}

/** Delete a list and its items. Trips made from it keep their own copy. */
export function deleteSavedListById(
  context: DataContext,
  input: unknown,
): Promise<Result<{ id: string }>> {
  return run(context, inputs.savedListOnly, input, async (scope, { listId }) => {
    await deleteSavedList(scope.db, scope.ownerId, listId);
    return { id: listId };
  });
}

/** Replace a list's items (name unchanged) and return the saved detail. */
async function saveItems(
  scope: OwnerScope,
  listId: string,
  items: SavedListItem[],
): Promise<SavedListDetail> {
  const detail = await loadDetail(scope, listId);
  await updateSavedList(scope.db, scope.ownerId, listId, { name: detail.name, items });
  return loadDetail(scope, listId);
}

/** Add an item to a list. An item already there (same normalised name and category) is REJECTED with EXISTS. */
export function addSavedListItem(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListDetail>> {
  return run(context, inputs.addSavedListItemInput, input, async (scope, request) => {
    const detail = await loadDetail(scope, request.listId);
    if (findListItemDuplicate(detail.items, request.name, request.category)) {
      refuse(fail("REJECTED", { reason: "EXISTS" }));
    }
    const item: SavedListItem = {
      id: `item-${crypto.randomUUID()}`,
      name: request.name,
      category: request.category,
      qty: request.qty,
    };
    return saveItems(scope, request.listId, [...detail.items, item]);
  });
}

/** Change one item's name, category or quantity. EXISTS if it would now match another item; NOT_FOUND for a bad item id. */
export function updateSavedListItem(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListDetail>> {
  return run(context, inputs.updateSavedListItemInput, input, async (scope, request) => {
    const detail = await loadDetail(scope, request.listId);
    if (!detail.items.some((item) => item.id === request.itemId)) refuse(fail("NOT_FOUND"));
    if (findListItemDuplicate(detail.items, request.name, request.category, request.itemId)) {
      refuse(fail("REJECTED", { reason: "EXISTS" }));
    }
    return saveItems(
      scope,
      request.listId,
      detail.items.map((item) =>
        item.id === request.itemId
          ? { id: item.id, name: request.name, category: request.category, qty: request.qty }
          : item,
      ),
    );
  });
}

export function removeSavedListItem(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListDetail>> {
  return run(context, inputs.removeSavedListItemInput, input, async (scope, request) => {
    const detail = await loadDetail(scope, request.listId);
    if (!detail.items.some((item) => item.id === request.itemId)) refuse(fail("NOT_FOUND"));
    return saveItems(
      scope,
      request.listId,
      detail.items.filter((item) => item.id !== request.itemId),
    );
  });
}

export interface SavedListCreated {
  id: string;
  name: string;
  itemCount: number;
}

/**
 * Save the chosen items of one of the owner's trips as a new list (#169): a snapshot of name, category and needed
 * quantity only, with no packed state and no trip details. Names are unique per owner once normalised (REJECTED /
 * NAME_TAKEN); an item id that is not on the trip is INVALID_INPUT (itemIds); another owner's trip is NOT_FOUND. The
 * trip is never changed. Duplicates are the screen's business: whatever it sends is saved, "keep both" included.
 */
export function saveTripAsList(
  context: DataContext,
  input: unknown,
): Promise<Result<SavedListCreated>> {
  return run(context, inputs.saveTripAsListInput, input, async (scope, request) => {
    const trip = await mustLoad(scope, request.tripId);
    const byId = new Map(trip.items.map((item) => [item.id, item]));
    const picked = [...new Set(request.itemIds)].map((id) => byId.get(id));
    if (picked.some((item) => !item)) refuse(fail("INVALID_INPUT", { fields: ["itemIds"] }));
    const existing = await listSavedLists(scope.db, scope.ownerId);
    if (listNameTaken(existing, request.name)) refuse(fail("REJECTED", { reason: "NAME_TAKEN" }));
    const created = await createSavedList(scope.db, scope.ownerId, {
      name: request.name,
      items: (picked as StoredTrip["items"]).map((item) => ({
        id: `item-${crypto.randomUUID()}`,
        name: item.name,
        category: item.category,
        qty: item.qty,
      })),
    });
    return { id: created.id, name: created.name, itemCount: created.items.length };
  });
}
