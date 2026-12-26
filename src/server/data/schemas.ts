// Input validation for every data-layer entry point. Strings are bounded, enums are closed, and ids are uuids,
// so nothing unexpected reaches the domain or the database.

import { z } from "zod";
import { ADDABLE_CATEGORIES } from "../../domain/item-ops";
import { APPEARANCES } from "../../domain/appearance";
import { THEME_IDS } from "../../domain/themes";
import { MAX_STOPS } from "../../domain/trip-stops";
import { MAX_TRIP_NAME_LENGTH, TRAVEL_MODES } from "../../domain/trip-route";
import {
  ITEM_CATEGORIES,
  STAPLE_CADENCES,
  TEMPERATURE_UNITS,
  TOILETRY_GROUP,
  WEATHER_STATUSES,
} from "../db/schema";
import { supportsSmartQuantity } from "../../domain/calc";
import { CUBES, canCarryLaundryFlag } from "../../domain/cubes";

export const tripId = z.uuid();
/** The six built-in themes, and nothing else: an unknown value is INVALID_INPUT (#48). */
export const theme = z.enum(THEME_IDS);
export const itemId = z.string().min(1).max(100);
export const scope = z.enum(["this-trip", "remember"]);
export const timing = z.enum(["main", "return", "packlast"]);
const name = z.string().trim().min(1).max(120);
const qty = z.number().int().min(1).max(999);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const tripConfig = z.object({
  laundry: z.boolean(),
  spare: z.boolean(),
  niceAttire: z.boolean(),
  occasionCount: z.number().int().min(1).max(8),
  reuseNice: z.boolean(),
  returnOutfit: z.boolean(),
});

export const sampleLocation = z.object({
  id: z.string().min(1).max(60),
  city: z.string().min(1).max(80),
  region: z.string().max(80),
  country: z.string().min(1).max(80),
  countryCode: z.string().length(2),
  label: z.string().min(1).max(240),
});

export const dates = z.object({ start: isoDate, end: isoDate });

export const tripOnly = z.object({ tripId });
export const tripItem = z.object({ tripId, itemId });
export const setPackedInput = z.object({
  tripId,
  itemId,
  packed: z.number().int().min(0).max(999),
});
/** "All in" and its Undo: up to 200 items' packed counts in one change. */
export const setPackedManyInput = z.object({
  tripId,
  entries: z
    .array(z.object({ itemId, packed: z.number().int().min(0).max(999) }))
    .min(1)
    .max(200),
});
const rememberExpectation = z
  .object({
    rowId: z.uuid(),
    version: z.number().int().min(1).max(2_147_483_647),
  })
  .strict()
  .nullable()
  .optional();
const requireRemember = (value: { scope: string; expected?: unknown }, ctx: z.RefinementCtx) => {
  if (value.scope === "remember" && value.expected === undefined)
    ctx.addIssue({ code: "custom", path: ["expected"], message: "Review your Staples first" });
};
export const editItemInput = z
  .object({ tripId, itemId, name, qty, timing, scope, expected: rememberExpectation })
  .superRefine(requireRemember);
export const removeItemInput = z
  .object({ tripId, itemId, scope, expected: rememberExpectation })
  .superRefine(requireRemember);
/** `intentId` is required: one per creation intent, kept through Retry (#553). Old clients without it are refused. */
export const addToiletryItemInput = z.object({
  tripId,
  intentId: z.uuid(),
  name,
  qty,
  packLast: z.boolean(),
  scope,
});
/** A custom item of any addable category (#147). The domain checks the same limits again; this gives field errors. */
export const addItemInput = z.object({
  tripId,
  name,
  category: z.enum(ADDABLE_CATEGORIES),
  neededQty: qty,
  /** Packing's "Edit list" puts the new item straight into the open cube. */
  cube: z.enum(CUBES).optional(),
});
/** Move one item to another cube (#385). Only the cube changes. */
export const moveItemToCubeInput = z.object({ tripId, itemId, cube: z.enum(CUBES) });
/** Turn a cube's "Morning of" flag on or off for one trip (#385). */
export const setMorningOfInput = z.object({ tripId, cube: z.enum(CUBES), on: z.boolean() });
// ---------------------------------------------------------------- saved lists (#167)
const savedListId = z.uuid();
const savedListName = z.string().trim().min(1).max(60);
const savedListItemName = z.string().trim().min(1).max(120);
const savedListQty = z.number().int().min(1).max(999);
export const savedListOnly = z.object({ listId: savedListId });
export const renameSavedListInput = z.object({ listId: savedListId, name: savedListName });
export const addSavedListItemInput = z.object({
  listId: savedListId,
  name: savedListItemName,
  category: z.enum(ITEM_CATEGORIES),
  qty: savedListQty,
});
export const updateSavedListItemInput = z.object({
  listId: savedListId,
  itemId: z.string().min(1).max(100),
  name: savedListItemName,
  category: z.enum(ITEM_CATEGORIES),
  qty: savedListQty,
});
export const removeSavedListItemInput = z.object({
  listId: savedListId,
  itemId: z.string().min(1).max(100),
});
export const saveTripAsListInput = z.object({
  tripId,
  name: savedListName,
  itemIds: z.array(z.string().min(1).max(100)).min(1).max(500),
});
export const updatePreferencesInput = z.object({
  tripId,
  config: tripConfig,
  /** The trip's `updatedAt` the recalculation preview was computed from (#203). */
  basedOn: z.string().max(40).optional(),
});

/**
 * The browser's claim about a place is only its id. Anything else it sends (city, region, coordinates) is
 * stripped here and never trusted: the server resolves the canonical place from the id (#47).
 */
export const locationSelection = z.object({ id: z.string().min(1).max(60) });

/** One stop as the browser names it: a place id plus the arrive and leave dates. At most six per trip. */
export const stopSelection = z.object({
  location: locationSelection,
  arrive: isoDate,
  leave: isoDate,
});
export const stopsSelection = z.array(stopSelection).min(1).max(MAX_STOPS);

/**
 * A trip's route is either the single-destination form (`location` + `start` + `end`, as before) or `stops`.
 * Exactly one form is accepted; a missing field of the chosen form is reported at its own path.
 */
function oneRouteForm(
  value: { location?: unknown; start?: unknown; end?: unknown; stops?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (value.stops !== undefined) {
    for (const key of ["location", "start", "end"] as const) {
      if (value[key] !== undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: "Use stops or location and dates" });
      }
    }
    return;
  }
  for (const key of ["location", "start", "end"] as const) {
    if (value[key] === undefined)
      ctx.addIssue({ code: "custom", path: [key], message: "Required" });
  }
}

const routeFields = {
  location: locationSelection.optional(),
  start: isoDate.optional(),
  end: isoDate.optional(),
  stops: stopsSelection.optional(),
};

/** Fly / Drive / Train or other (#379). null clears the choice. */
export const travelMode = z.enum(TRAVEL_MODES);
/** The owner's own trip name: trimmed, at most 60 characters. Blank is allowed and stored as no name (the stops are shown). */
export const tripName = z.string().trim().max(MAX_TRIP_NAME_LENGTH);
/**
 * The optional trip fields (#379). `origin` is a place id like a stop's (resolved server-side, never trusted); left out it
 * defaults to the account's home city, null means no origin. `travelMode` and `name` left out mean none (a copy keeps the source's mode).
 */
const travelFields = {
  origin: locationSelection.nullable().optional(),
  travelMode: travelMode.nullable().optional(),
  name: tripName.nullable().optional(),
};

export const createTripInput = z
  .object({
    ...routeFields,
    ...travelFields,
    config: tripConfig,
    /** Travel when left out. */
    theme: theme.optional(),
    /** Start from this saved list instead of staples and recommendations (#170). Looked up by owner, never trusted. */
    savedListId: savedListId.optional(),
  })
  .superRefine(oneRouteForm);
export const copyTripInput = z
  .object({
    sourceId: tripId,
    ...routeFields,
    ...travelFields,
    /** The preferences chosen on the copy's Shape step. The source trip's own when left out. */
    config: tripConfig.optional(),
    /** The source trip's theme when left out. */
    theme: theme.optional(),
  })
  .superRefine(oneRouteForm);
/** Replace the stops of a saved trip. */
export const setStopsInput = z.object({
  tripId,
  stops: stopsSelection,
  /** The trip's `updatedAt` the editor was based on (#389); if the trip was saved since, nothing is applied (STALE). */
  basedOn: z.string().max(40).optional(),
});
/** Change a saved trip's origin, travel mode and/or name; a field left out is unchanged, null clears it. At least one is required. */
export const updateTripTravelInput = z
  .object({
    tripId,
    ...travelFields,
    /** The trip's `updatedAt` the editor was based on (#389); if the trip was saved since, nothing is applied (STALE). */
    basedOn: z.string().max(40).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.origin === undefined && value.travelMode === undefined && value.name === undefined) {
      ctx.addIssue({ code: "custom", path: ["origin"], message: "Nothing to change" });
    }
  });
/** The account's home city: a place id (resolved server-side), or null to clear it. */
export const setHomeCityInput = z.object({ location: locationSelection.nullable() });
export const setThemeInput = z.object({ tripId, theme });
/** Both stamp slots at once (#151): the typed text, or null for automatic. The service trims, upper-cases and validates. */
export const setStampLabelsInput = z.object({
  tripId,
  slot1: z.string().max(64).nullable(),
  slot2: z.string().max(64).nullable(),
  /** Which slots the person changed; an unchanged slot keeps its stored value untouched. Omitted means both. */
  changed: z.tuple([z.boolean(), z.boolean()]).optional(),
});

export const stapleInput = z
  .object({
    semanticId: z.string().min(1).max(100),
    name,
    category: z.enum(ITEM_CATEGORIES),
    qty,
    cadence: z.enum(STAPLE_CADENCES),
    packLast: z.boolean(),
    groupId: z.literal(TOILETRY_GROUP).optional(),
    laundryHalves: z.boolean().optional(),
    cube: z.enum(CUBES).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.laundryHalves && !canCarryLaundryFlag(value.semanticId)) {
      ctx.addIssue({
        code: "custom",
        path: ["laundryHalves"],
        message: "Underwear and socks are always one per day",
      });
    }
    if (
      value.cadence === "smart" &&
      (!supportsSmartQuantity(value.semanticId) ||
        !["Clothing", "Nice attire"].includes(value.category))
    ) {
      ctx.addIssue({ code: "custom", path: ["cadence"], message: "Unsupported Smart item" });
    }
  });

export const stapleOnly = z.object({ semanticId: z.string().min(1).max(100) });

/** Required command metadata, separate from content used by seed/setup. Null means explicit absence. */
export const stapleExpectation = z
  .object({
    rowId: z.uuid(),
    version: z.number().int().min(1).max(2_147_483_647),
  })
  .strict()
  .nullable();
/** Complete captured membership, independent of the edited selection. Empty is explicit and valid. */
export const saveStaplesSetupInput = z.object({
  staples: z.array(stapleInput).max(100),
  baseline: z
    .array(
      z
        .object({
          semanticId: z.string().min(1).max(100),
          revision: stapleExpectation.unwrap(),
        })
        .strict(),
    )
    .max(100)
    .superRefine((entries, ctx) => {
      if (
        new Set(entries.map((entry) => entry.semanticId)).size !== entries.length ||
        new Set(entries.map((entry) => entry.revision.rowId)).size !== entries.length
      ) {
        ctx.addIssue({ code: "custom", message: "Duplicate baseline identity" });
      }
    }),
});
export const checkedStapleInput = z.object({
  staple: stapleInput,
  expected: stapleExpectation,
});
export const checkedStapleOnly = stapleOnly.extend({ expected: stapleExpectation });

export const none = z.object({}).strict();

export const weatherSettingsInput = z
  .object({ weatherOptIn: z.boolean(), temperatureUnit: z.enum(TEMPERATURE_UNITS) })
  .partial();
export const appearanceInput = z.object({ appearance: z.enum(APPEARANCES) });
const semanticId = z.string().min(1).max(100);
export const weatherSuggestionInput = z.object({
  tripId,
  semanticId,
  status: z.enum(WEATHER_STATUSES),
  /** A short rule signature, never raw weather. */
  ruleSignature: z.string().max(200),
});
export const tripWeatherSuggestions = z.object({ tripId });

const weatherDecisionState = z.object({
  semanticId,
  ruleSignature: z.string().max(200),
});
const weatherApplyItem = z.object({
  semanticId,
  name,
  category: z.enum(ITEM_CATEGORIES),
  qty,
  optional: z.boolean(),
  groupId: z.literal(TOILETRY_GROUP).optional(),
});
const weatherClothingLine = z.object({
  id: semanticId,
  semanticId: semanticId.optional(),
  name,
  category: z.enum(ITEM_CATEGORIES),
  qty,
  optional: z.boolean().optional(),
  groupId: z.literal(TOILETRY_GROUP).optional(),
});
export const weatherAcceptedChange = z.discriminatedUnion("kind", [
  weatherDecisionState.extend({ kind: z.literal("add"), item: weatherApplyItem }),
  weatherDecisionState.extend({ kind: z.literal("remove") }),
  weatherDecisionState.extend({
    kind: z.literal("split"),
    clothing: z.array(weatherClothingLine).min(1).max(4),
  }),
]);

/** Review decisions contain rule signatures and item definitions, never raw weather. */
export const weatherReviewInput = z.object({
  tripId,
  accepted: z.array(weatherAcceptedChange).max(20),
  skipped: z.array(weatherDecisionState).max(20),
});

/** One atomic Shape-the-list save: create/copy the trip and persist the displayed weather rows together. */
export const createTripWithWeatherInput = z
  .object({
    mode: z.enum(["create", "copy"]),
    sourceId: tripId.nullable(),
    ...routeFields,
    ...travelFields,
    config: tripConfig,
    /** Legacy compatibility override. New Plan clients omit it. */
    theme: theme.optional(),
    accepted: z.array(weatherAcceptedChange).max(20),
  })
  .superRefine((value, ctx) => {
    oneRouteForm(value, ctx);
    if (value.mode === "copy" && !value.sourceId) {
      ctx.addIssue({ code: "custom", path: ["sourceId"], message: "Required" });
    }
    if (value.mode === "create" && value.sourceId) {
      ctx.addIssue({ code: "custom", path: ["sourceId"], message: "Not allowed" });
    }
  });
