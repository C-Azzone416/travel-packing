import { readFileSync } from "node:fs";
import { useEffect } from "react";
import { useSaveStatus } from "@/components/shell/SaveStatus";
import { SYNTHETIC_STAPLES } from "@/domain/calc/staples";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Staple } from "@/domain/trip";
import { renderInApp } from "@/test/providers";
import { sampleLifecycleState } from "@/features/trips/fixtures";
import { createMemoryTripsSource, type TripsSource } from "@/features/trips/trips-source";
import { TripsSourceProvider } from "@/features/trips/TripsSourceProvider";
import { STAPLE_COUNT_RULES } from "./staple-count-rules";
import { StaplesScreen } from "./StaplesScreen";

vi.mock("next/navigation", () => ({ usePathname: () => "/staples" }));

type Memory = ReturnType<typeof memory>;
let saveApi: ReturnType<typeof useSaveStatus>;
function SaveStatusCapture() {
  const api = useSaveStatus();
  useEffect(() => {
    saveApi = api;
  }, [api]);
  return null;
}

function memory(extra: Staple[] = []) {
  return createMemoryTripsSource(sampleLifecycleState(), {
    staples: [...SYNTHETIC_STAPLES, ...extra],
    now: () => 1,
    newId: () => "new",
    today: () => "2026-10-16",
  });
}

/** jsdom has no media queries: pick the laptop (>= 1024px) or the phone layout, and a tall or short screen. */
function viewport(laptop: boolean, short = false) {
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 1024px") ? laptop : query.includes("max-height") && short,
    media: query,
    addEventListener: (_type: string, notify: () => void) => listeners.add(notify),
    removeEventListener: (_type: string, notify: () => void) => listeners.delete(notify),
  })) as unknown as typeof window.matchMedia;
  return (next: boolean) => {
    laptop = next;
    for (const notify of [...listeners]) notify();
  };
}

const TEES: Staple = {
  id: "tops",
  name: "Tees",
  qty: 1,
  cadence: "per day",
  category: "Clothing",
  packLast: false,
  laundryHalves: true,
};

function setup(
  options: {
    laptop?: boolean;
    short?: boolean;
    wrap?: (base: Memory) => TripsSource;
    extra?: Staple[];
    removeStaple?: (id: string, expected: NonNullable<Staple["revision"]>) => Promise<Staple[]>;
  } = {},
) {
  const setLaptop = viewport(options.laptop ?? true, options.short);
  const base = memory(options.extra);
  const source = options.wrap ? options.wrap(base) : base;
  const user = userEvent.setup();
  renderInApp(
    <TripsSourceProvider source={source}>
      <SaveStatusCapture />
      <StaplesScreen removeStaple={options.removeStaple} />
    </TripsSourceProvider>,
  );
  return { user, source: base, setLaptop };
}

const ready = () => screen.findByRole("heading", { name: "Staples", level: 1 });
const loaded = async () => {
  await ready();
  await screen.findByRole("form", { name: "Add a staple" });
};
const card = (name: string) => screen.getByRole("region", { name });
const rowFor = (id: string) => document.querySelector(`[data-staple-id="${id}"]`) as HTMLElement;
const problem = () => document.getElementById("staple-add-problem");
const live = () => screen.getByRole("status", { name: "Staples updates" });

/** Turns the opt-in preview on (the laptop switch, or the phone dock's bar). */
async function previewOn(user: ReturnType<typeof userEvent.setup>, laptop = true) {
  await user.click(
    laptop
      ? screen.getByRole("switch", { name: "Preview a trip" })
      : screen.getByRole("button", { name: "Preview a trip" }),
  );
}
/** What a row shows, without the screen-reader-only sentence. */
const rowText = (id: string) =>
  Array.from(rowFor(id).querySelectorAll("button")[0].childNodes)
    .map((node) => ((node as HTMLElement).classList?.contains("sr-only") ? "" : node.textContent))
    .join(" ");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

describe("laptop: the page", () => {
  it("shows the title, the lede, the cube cards in order with counts, and the preview", async () => {
    setup();
    await loaded();
    expect(screen.getByText(/Your Staples start every new trip/)).toBeTruthy();
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings.slice(0, 5)).toEqual(["Clothing", "Toiletries", "Tech", "Documents", "Misc"]);
    // The preview is off: a cube head is only its staple count (an item total is a preview number).
    expect(within(card("Clothing")).getByText("3 staples")).toBeTruthy();
    expect(within(card("Toiletries")).getByText("4 staples")).toBeTruthy();
    expect(within(card("Documents")).getByText("No staples yet")).toBeTruthy();
    expect(within(card("Misc")).getByText("2 staples")).toBeTruthy();
    for (const name of ["Clothing", "Toiletries", "Misc"]) {
      expect(within(card(name)).queryByText(/items/)).toBeNull();
    }
    expect(screen.getByLabelText("Preview")).toBeTruthy();
    expect(
      screen.getByText("Weather suggestions and special items", { exact: false }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Saved lists" })).toBeTruthy();
  });

  it("keeps the setup count rules reachable in a closed lede disclosure", async () => {
    const { user } = setup();
    await loaded();
    const summary = screen.getByText("How counts work", { selector: "summary" });
    const disclosure = summary.closest("details") as HTMLDetailsElement;
    expect(disclosure.open).toBe(false);
    for (const rule of STAPLE_COUNT_RULES) {
      const label = within(disclosure).getByText(rule.label);
      const item = label.closest("li");
      expect(item).toBeTruthy();
      expect(item!.textContent).toBe(`${rule.label} ${rule.description}`);
    }
    expect(within(disclosure).getByText(/Items marked ↻ are halved/)).toBeTruthy();
    await user.click(summary);
    expect(disclosure.open).toBe(true);
  });

  it("shows each row's saved rule only, with no count, while the preview is off", async () => {
    setup({
      extra: [
        TEES,
        { ...TEES, id: "nightly", name: "Nightly", cadence: "per night", qty: 2 },
        { ...TEES, id: "smarty", name: "Smarty", cadence: "smart", laundryHalves: undefined },
      ],
    });
    await loaded();
    expect(rowText("underwear")).toContain("1 per day");
    expect(rowText("last-toothbrush")).toContain("1 per trip");
    expect(rowText("nightly")).toContain("2 per night");
    expect(rowText("smarty")).toContain("Smart");
    expect(within(rowFor("smarty")).queryByText("1 smart")).toBeNull();
    // No "× N" and no total anywhere in a row, and no arrow.
    for (const row of document.querySelectorAll("[data-staple-id]")) {
      expect(row.textContent).not.toMatch(/×|→/);
    }
    expect(within(rowFor("last-laptop")).getByText("Pack last")).toBeTruthy();
  });

  it("starts with the preview off, in a reserved card, and off again after a remount", async () => {
    const { user } = setup();
    await loaded();
    const switchEl = screen.getByRole("switch", { name: "Preview a trip" });
    expect(switchEl).toHaveProperty("checked", false);
    expect(screen.getByText(/Nothing here changes your Staples/)).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(switchEl.getAttribute("aria-controls")).toBeTruthy();
    expect(document.getElementById(switchEl.getAttribute("aria-controls")!)!.hidden).toBe(true);
    await user.click(switchEl);
    expect(switchEl).toHaveProperty("checked", true);
    cleanup();
    setup();
    await loaded();
    expect(screen.getByRole("switch", { name: "Preview a trip" })).toHaveProperty("checked", false);
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("shows each row's rule and, with the preview on, a labelled total after an arrow", async () => {
    const { user } = setup({
      extra: [
        {
          ...TEES,
          id: "nightly",
          name: "Nightly",
          cadence: "per night",
          qty: 1,
          laundryHalves: undefined,
        },
      ],
    });
    await loaded();
    await previewOn(user);
    // 4 nights = 5 days: 1 per day = 5, 1 per night = 4, 1 per trip = 1.
    expect(rowText("underwear")).toMatch(/1 per day\s*→\s*5/);
    expect(rowText("nightly")).toMatch(/1 per night\s*→\s*4/);
    expect(rowText("last-toothbrush")).toMatch(/1 per trip\s*→\s*1/);
    expect(within(rowFor("underwear")).getByText("5 for a 4-night trip")).toBeTruthy();
    expect(within(rowFor("underwear")).getByText("→").getAttribute("aria-hidden")).toBe("true");
    for (const row of document.querySelectorAll("[data-staple-id]")) {
      expect(row.textContent).not.toContain("×");
    }
    expect(within(rowFor("last-laptop")).getByText("Pack last")).toBeTruthy();
  });

  it("shows the loading state, then the page", async () => {
    const gate = deferred<void>();
    setup({
      wrap: (base) => ({
        ...base,
        listStaples: async () => (await gate.promise, base.listStaples()),
      }),
    });
    expect(screen.getByRole("region", { name: "Loading staples" }).getAttribute("aria-busy")).toBe(
      "true",
    );
    await act(async () => gate.resolve());
    await loaded();
  });

  it("shows a load error with Try again that recovers", async () => {
    viewport(true);
    const base = memory();
    const listStaples = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockImplementation(() => base.listStaples());
    const user = userEvent.setup();
    renderInApp(
      <TripsSourceProvider source={{ ...base, listStaples }}>
        <StaplesScreen />
      </TripsSourceProvider>,
    );
    expect(await screen.findByText("Couldn’t load your staples.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await loaded();
  });

  it("opening the screen never shows Saving…", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const gate = deferred<void>();
      setup({
        wrap: (base) => ({
          ...base,
          listStaples: async () => (await gate.promise, base.listStaples()),
        }),
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(screen.queryByText("Saving…")).toBeNull();
      await act(async () => gate.resolve());
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the list is empty", async () => {
    setup({ wrap: (base) => ({ ...base, listStaples: async () => [] }) });
    await loaded();
    expect(screen.getByText(/Your Staples list is intentionally empty/)).toBeTruthy();
  });
});

describe("laptop: the preview", () => {
  it("scales per-day totals with the slider and announces the value as nights", async () => {
    const { user } = setup();
    await loaded();
    await previewOn(user);
    const slider = screen.getByRole("slider", { name: "Preview a trip of" });
    expect(slider.getAttribute("aria-valuetext")).toBe("4 nights");
    fireEvent.change(slider, { target: { value: "6" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("6 nights");
    expect(within(rowFor("underwear")).getByText("7 for a 6-night trip")).toBeTruthy();
    fireEvent.change(slider, { target: { value: "1" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("1 night");
    expect(within(rowFor("underwear")).getByText("2 for a 1-night trip")).toBeTruthy();
    fireEvent.change(slider, { target: { value: "21" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("21 nights");
    expect(within(rowFor("underwear")).getByText("22 for a 21-night trip")).toBeTruthy();
  });

  it("halves the staples marked ↻ when laundry is on, and says what it saves", async () => {
    const { user } = setup({ extra: [TEES] });
    await loaded();
    await previewOn(user);
    // 4 nights: a real trip gives tops 4 (days minus the return-outfit day); laundry halves it to 2.
    expect(within(rowFor("tops")).getByText("4").closest("del")).toBeTruthy();
    expect(within(rowFor("tops")).getByText("2").closest("ins")).toBeTruthy();
    expect(
      within(rowFor("tops")).getByText("2 for a 4-night trip, reduced from 4 with laundry"),
    ).toBeTruthy();
    expect(screen.getByText("Laundry saves 2 (anything marked ↻ is halved).")).toBeTruthy();
    const laundry = screen.getByRole("switch", { name: "Laundry on the trip" });
    expect(laundry).toHaveProperty("checked", true);
    await user.click(laundry);
    expect(laundry).toHaveProperty("checked", false);
    expect(within(rowFor("tops")).queryByText("2", { selector: "ins" })).toBeNull();
    expect(within(rowFor("tops")).getByText("4 for a 4-night trip")).toBeTruthy();
    expect(
      screen.getByText("Laundry would save 2. Underwear and socks stay one per day."),
    ).toBeTruthy();
  });

  it("totals the preview in the cube heads and By cube, and never lists the rows a second time", async () => {
    const { user } = setup({ extra: [TEES] });
    await loaded();
    await previewOn(user);
    const preview = screen.getByLabelText("Preview");
    expect(screen.queryByRole("heading", { name: "Scales with the trip" })).toBeNull();
    expect(within(preview).queryAllByRole("listitem")).toHaveLength(5); // only the By cube lines
    expect(within(preview).queryByText("Underwear")).toBeNull();
    const byCube = within(preview).getByRole("heading", { name: "By cube" })
      .nextElementSibling as HTMLElement;
    const perCube = within(byCube)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(perCube).toEqual(["Clothing13", "Toiletries4", "Tech2", "Documents0", "Misc2"]);
    // A cube head's total equals the sum of its row totals, and equals the By cube line.
    expect(within(card("Clothing")).getByText("4 staples · 13 items for 4 nights")).toBeTruthy();
    for (const [name, count] of [
      ["Clothing", 13],
      ["Toiletries", 4],
      ["Tech", 2],
      ["Misc", 2],
    ] as const) {
      const rows = Array.from(card(name).querySelectorAll("[data-staple-id]"));
      const sum = rows.reduce(
        (total, row) =>
          total +
          Number(
            Array.from(row.querySelectorAll(".sr-only"), (n) =>
              /^(\d+) for a 4-night/.exec(n.textContent ?? ""),
            ).find(Boolean)![1],
          ),
        0,
      );
      expect(sum, name).toBe(count);
    }
    expect(within(preview).getByText("items for 4 nights")).toBeTruthy();
    expect(within(preview).getByText(/Weather suggestions and special items/)).toBeTruthy();
  });

  it("announces the preview turning on and off, and names the switch's panel", async () => {
    const { user } = setup();
    await loaded();
    const switchEl = screen.getByRole("switch", { name: "Preview a trip" });
    await user.click(switchEl);
    expect(live().textContent).toBe("Preview on: 19 items for 4 nights.");
    expect(document.getElementById(switchEl.getAttribute("aria-controls")!)!.hidden).toBe(false);
    await user.click(switchEl);
    expect(live().textContent).toBe("Preview off.");
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("never writes: toggling, the slider and laundry change nothing stored, and drafts and the open editor survive", async () => {
    const upsert = vi.fn();
    const { user, source } = setup({
      extra: [TEES],
      wrap: (base) => ({
        ...base,
        listStaples: async () => [...(await base.listStaples()), TEES],
        upsertStaple: async (staple, expected) => (
          upsert(staple),
          base.upsertStaple(staple, expected)
        ),
      }),
    });
    await loaded();
    const before = JSON.stringify(source.staplesSnapshot());
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    expect(screen.getByRole("group", { name: "Edit Laptop" })).toBeTruthy();
    await previewOn(user);
    fireEvent.change(screen.getByRole("slider", { name: "Preview a trip of" }), {
      target: { value: "9" },
    });
    await user.click(screen.getByRole("switch", { name: "Laundry on the trip" }));
    await user.click(screen.getByRole("switch", { name: "Preview a trip" }));
    expect(screen.getByRole("group", { name: "Edit Laptop" })).toBeTruthy();
    expect(upsert).not.toHaveBeenCalled();
    expect(JSON.stringify(source.staplesSnapshot())).toBe(before);
  });
});

describe("laptop: the inline editor", () => {
  it("opens under the row, one at a time, and closes with Escape and returns focus", async () => {
    const { user } = setup();
    await loaded();
    const socks = within(rowFor("socks")).getByRole("button", { name: /^Socks/ });
    await user.click(socks);
    expect(socks.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("group", { name: "Edit Socks" })).toBeTruthy();
    const underwear = within(rowFor("underwear")).getByRole("button", { name: /^Underwear/ });
    await user.click(underwear);
    expect(screen.queryByRole("group", { name: "Edit Socks" })).toBeNull();
    expect(screen.getByRole("group", { name: "Edit Underwear" })).toBeTruthy();
    // Tapping the row again closes it.
    await user.click(underwear);
    expect(screen.queryByRole("group", { name: "Edit Underwear" })).toBeNull();
    await user.click(underwear);
    const group = screen.getByRole("group", { name: "Edit Underwear" });
    within(group)
      .getByRole("button", { name: /^More / })
      .focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Edit Underwear" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(underwear));
  });

  it("changes the count and saves as it goes, applying to future trips only", async () => {
    const gate = deferred<void>();
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => (
          await gate.promise,
          base.upsertStaple(staple, expected)
        ),
      }),
    });
    await loaded();
    const tripsBefore = JSON.stringify(source.snapshot().trips);
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    const group = screen.getByRole("group", { name: "Edit Laptop" });
    await user.click(within(group).getByRole("button", { name: /^More / }));
    // The editor shows it at once; the list is stored only after the server answers.
    expect(
      within(within(group).getByRole("group", { name: "Quantity for Laptop" })).getByRole("status")
        .textContent,
    ).toBe("2");
    expect(source.staplesSnapshot().find((s) => s.id === "last-laptop")!.qty).toBe(1);
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "last-laptop")!.qty).toBe(2),
    );
    expect(rowText("last-laptop")).toContain("2 per trip");
    expect(JSON.stringify(source.snapshot().trips)).toBe(tripsBefore);
  });

  it("blocks quick same-row changes until the first confirmed save", async () => {
    const calls: number[] = [];
    const gate = deferred<void>();
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => {
          calls.push(staple.qty);
          if (calls.length === 1) await gate.promise;
          return base.upsertStaple(staple, expected);
        },
      }),
    });
    await loaded();
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    const more = within(screen.getByRole("group", { name: "Edit Laptop" })).getByRole("button", {
      name: /^More /,
    });
    await user.click(more);
    await user.click(more);
    await user.click(more);
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "last-laptop")!.qty).toBe(2),
    );
    expect(calls).toEqual([2]);
    expect(saveApi.status).toBe("saved");
    expect(more.matches(":disabled")).toBe(false);
  });

  it("changes the cadence with the three chips, including per night", async () => {
    const { user, source } = setup();
    await loaded();
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    const scales = screen.getByRole("group", { name: "How Laptop scales" });
    expect(
      within(scales)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["per trip", "per day", "per night"]);
    expect(
      within(scales).getByRole("button", { name: "per trip" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await user.click(within(scales).getByRole("button", { name: "per night" }));
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "last-laptop")!.cadence).toBe(
        "per night",
      ),
    );
    // The row shows the saved rule, not a trip total.
    expect(rowText("last-laptop")).toContain("1 per night");
  });

  it("moves a staple to another cube", async () => {
    const { user, source } = setup();
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Cube for Sleepwear" }),
      "documents",
    );
    await waitFor(() => expect(within(card("Documents")).getByText("Sleepwear")).toBeTruthy());
    const saved = source.staplesSnapshot().find((s) => s.id === "sleepwear")!;
    expect(saved.category).toBe("Other essentials");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Cube for Sleepwear" }),
      "toiletries",
    );
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "sleepwear")!.groupId).toBeTruthy(),
    );
  });

  it("toggles ↻ Fewer with laundry on and off", async () => {
    const { user, source } = setup();
    await loaded();
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    const toggle = screen.getByRole("switch", { name: "Fewer with laundry" });
    expect(toggle.textContent).toBe("Fewer with laundry · off");
    await user.click(toggle);
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "last-laptop")!.laundryHalves).toBe(
        true,
      ),
    );
    expect(toggle.textContent).toBe("Fewer with laundry · on");
    expect(within(rowFor("last-laptop")).getByText("Fewer with laundry")).toBeTruthy();
    await user.click(toggle);
    await waitFor(() =>
      expect(
        source.staplesSnapshot().find((s) => s.id === "last-laptop")!.laundryHalves,
      ).toBeUndefined(),
    );
  });

  it("explains why underwear and socks cannot carry ↻", async () => {
    const { user } = setup();
    await loaded();
    await user.click(within(rowFor("underwear")).getByRole("button", { name: /^Underwear/ }));
    const toggle = screen.getByRole("switch", { name: "Fewer with laundry" });
    expect(toggle).toHaveProperty("disabled", true);
    expect(
      screen.getByText("Underwear and socks stay one per day, with or without laundry."),
    ).toBeTruthy();
    expect(toggle.getAttribute("aria-describedby")).toBeTruthy();
  });

  it("explains a legacy Smart staple instead of offering ↻", async () => {
    const { user } = setup({
      extra: [
        { ...TEES, id: "nice-top", name: "Nice top", cadence: "smart", laundryHalves: undefined },
      ],
    });
    await loaded();
    await user.click(within(rowFor("nice-top")).getByRole("button", { name: /^Nice top/ }));
    expect(screen.getByRole("switch", { name: "Fewer with laundry" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByText(/follows your trip's preferences/)).toBeTruthy();
  });

  it("flips Pack last", async () => {
    const { user, source } = setup();
    await loaded();
    await user.click(within(rowFor("sunglasses")).getByRole("button", { name: /^Sunglasses/ }));
    await user.click(screen.getByRole("switch", { name: "Pack last" }));
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "sunglasses")!.packLast).toBe(true),
    );
  });

  it("removes a staple and says so", async () => {
    const removeStaple = vi.fn(async (id: string) =>
      (await memory().listStaples()).filter((s) => s.id !== id),
    );
    const { user } = setup({ removeStaple });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rowFor("sleepwear")).toBeNull());
    expect(removeStaple).toHaveBeenCalledWith(
      "sleepwear",
      expect.objectContaining({ rowId: expect.any(String), version: 1 }),
    );
    expect(live().textContent).toBe("Sleepwear removed from future trips.");
  });

  it("retains the failed intent on screen while stored content stays unchanged", async () => {
    const { user, source } = setup({
      wrap: (base) => ({ ...base, upsertStaple: () => Promise.reject(new Error("down")) }),
    });
    await loaded();
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    await user.click(screen.getByRole("button", { name: /^More / }));
    expect(await screen.findByRole("button", { name: /not saved/i })).toBeTruthy();
    await waitFor(() => expect(rowText("last-laptop")).toContain("2 per trip"));
    expect(source.staplesSnapshot().find((row) => row.id === "last-laptop")!.qty).toBe(1);
  });
});

describe("renaming, Smart, and removing", () => {
  it("renames a staple from the inline editor, saving when the field is left", async () => {
    const { user, source } = setup();
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    const field = screen.getByRole("textbox", { name: "Name" });
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("name")).toBe("packing-item-name");
    await user.clear(field);
    await user.type(field, "  Pyjamas ");
    expect(source.staplesSnapshot().find((s) => s.id === "sleepwear")!.name).toBe("Sleepwear");
    await user.tab();
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "sleepwear")!.name).toBe("Pyjamas"),
    );
    expect(within(rowFor("sleepwear")).getByRole("button", { name: /^Pyjamas/ })).toBeTruthy();
    expect(source.staplesSnapshot().filter((s) => s.name === "Pyjamas")).toHaveLength(1);
  });

  it("saves a rename on Enter, and refuses an empty or taken name without saving", async () => {
    const upsertStaple = vi.fn();
    const { user, source } = setup({ wrap: (base) => ({ ...base, upsertStaple }) });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    const group = () => within(screen.getByRole("group", { name: "Edit Sleepwear" }));
    const field = screen.getByRole("textbox", { name: "Name" });
    await user.clear(field);
    await user.keyboard("{Enter}");
    expect(group().getByRole("alert").textContent).toBe("Enter a name.");
    await user.type(field, "socks");
    await user.keyboard("{Enter}");
    expect(group().getByRole("alert").textContent).toBe("You already have Socks.");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    await user.type(field, "x");
    expect(group().queryByRole("alert")).toBeNull();
    await user.clear(field);
    await user.type(field, "Sleepwear");
    await user.tab();
    expect(upsertStaple).not.toHaveBeenCalled();
    expect(source.staplesSnapshot().find((s) => s.id === "sleepwear")!.name).toBe("Sleepwear");
  });

  it("renames from the phone sheet", async () => {
    const { user, source } = setup({ laptop: false });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    const field = within(screen.getByRole("dialog")).getByRole("textbox", { name: "Name" });
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("name")).toBe("packing-item-name");
    await user.clear(field);
    await user.type(field, "Pyjamas");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "sleepwear")!.name).toBe("Pyjamas"),
    );
    expect(screen.getByRole("dialog", { name: "Pyjamas" })).toBeTruthy();
  });

  it("offers a Smart chip only to staples that have a Smart quantity, and can go back to it", async () => {
    const bottoms: Staple = {
      id: "bottoms",
      name: "Bottoms",
      qty: 1,
      cadence: "smart",
      category: "Clothing",
      packLast: false,
    };
    const { user, source } = setup({ extra: [bottoms] });
    await loaded();
    await user.click(within(rowFor("bottoms")).getByRole("button", { name: /^Bottoms/ }));
    const scales = screen.getByRole("group", { name: "How Bottoms scales" });
    expect(within(scales).getByRole("button", { name: "smart" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await user.click(within(scales).getByRole("button", { name: "per day" }));
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "bottoms")!.cadence).toBe("per day"),
    );
    await user.click(within(scales).getByRole("button", { name: "smart" }));
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "bottoms")!.cadence).toBe("smart"),
    );
    // A laptop has no Smart quantity: three chips only.
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    const laptopScales = screen.getByRole("group", { name: "How Laptop scales" });
    expect(within(laptopScales).queryByRole("button", { name: "smart" })).toBeNull();
  });

  it("blocks pending removal, then permits a new explicit removal with the confirmed token", async () => {
    const gate = deferred<void>();
    const removeStaple = vi.fn((id: string, expected: NonNullable<Staple["revision"]>) =>
      source.removeStaple(id, expected),
    );
    const { user, source } = setup({
      removeStaple,
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => {
          await gate.promise;
          return base.upsertStaple(staple, expected);
        },
      }),
    });
    await loaded();
    const captured = source.staplesSnapshot().find((row) => row.id === "sleepwear")!.revision!;
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.click(screen.getByRole("button", { name: /^More / }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(removeStaple).not.toHaveBeenCalled();
    await act(async () => gate.resolve());
    await waitFor(() => expect(saveApi.status).toBe("saved"));
    expect(removeStaple).not.toHaveBeenCalled();
    expect(source.staplesSnapshot().find((row) => row.id === "sleepwear")).toMatchObject({
      qty: 2,
      revision: { ...captured, version: 2 },
    });
    expect(rowFor("sleepwear")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rowFor("sleepwear")).toBeNull());
    expect(removeStaple).toHaveBeenCalledWith("sleepwear", { ...captured, version: 2 });
  });

  it("does not enqueue edits or removal while the staple is pending", async () => {
    const calls: number[] = [];
    const gate = deferred<void>();
    const removeStaple = vi.fn((id: string, expected: NonNullable<Staple["revision"]>) =>
      source.removeStaple(id, expected),
    );
    const { user, source } = setup({
      removeStaple,
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => {
          calls.push(staple.qty);
          await gate.promise;
          return base.upsertStaple(staple, expected);
        },
      }),
    });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    const more = within(screen.getByRole("group", { name: "Edit Sleepwear" })).getByRole("button", {
      name: /^More /,
    });
    await user.click(more);
    await user.click(more);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => gate.resolve());
    await waitFor(() => expect(saveApi.status).toBe("saved"));
    expect(removeStaple).not.toHaveBeenCalled();
    expect(calls).toEqual([2]);
    expect(source.staplesSnapshot().find((row) => row.id === "sleepwear")!.qty).toBe(2);
  });
});

describe("adding a staple", () => {
  it("adds to the chosen cube on a laptop, saved after the server confirms", async () => {
    const gate = deferred<void>();
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => (
          await gate.promise,
          base.upsertStaple(staple, expected)
        ),
      }),
    });
    await loaded();
    const itemName = screen.getByRole("textbox", { name: "Staple name" });
    expect(itemName.getAttribute("autocomplete")).toBe("off");
    expect(itemName.getAttribute("name")).toBe("packing-item-name");
    expect(itemName.closest("form")?.getAttribute("autocomplete")).toBe("off");
    await user.type(itemName, "  Phone charger ");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Cube for the new staple" }),
      "tech",
    );
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    expect(within(card("Tech")).getByText("Phone charger")).toBeTruthy();
    expect(source.staplesSnapshot().some((row) => row.name === "Phone charger")).toBe(false);
    await act(async () => gate.resolve());
    await waitFor(() => expect(within(card("Tech")).getByText("Phone charger")).toBeTruthy());
    const saved = source.staplesSnapshot().find((s) => s.name === "Phone charger")!;
    expect(saved).toMatchObject({ qty: 1, cadence: "per trip", category: "Tech", packLast: false });
    expect(saved.id).toMatch(/^staple-/);
    expect(screen.getByRole("textbox", { name: "Staple name" })).toHaveProperty("value", "");
    expect(live().textContent).toBe("Phone charger added to Tech.");
    expect(await screen.findByText("Phone charger saved for future trips.")).toBeTruthy();
  });

  it("asks for a name, and treats spaces as empty", async () => {
    const upsertStaple = vi.fn();
    const { user } = setup({ wrap: (base) => ({ ...base, upsertStaple }) });
    await loaded();
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    expect(problem()?.textContent).toBe("Enter a name.");
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "   ");
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    expect(problem()?.textContent).toBe("Enter a name.");
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "x");
    expect(problem()).toBeNull();
    expect(upsertStaple).not.toHaveBeenCalled();
  });

  it("refuses a duplicate (ignoring case) and offers to edit the existing one", async () => {
    const { user, source } = setup();
    await loaded();
    const before = source.staplesSnapshot().length;
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "  socks ");
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    const alert = problem() as HTMLElement;
    expect(alert.textContent).toBe("You already have Socks. Edit it instead.");
    expect(source.staplesSnapshot()).toHaveLength(before);
    await user.click(within(alert).getByRole("button", { name: "Edit it instead" }));
    expect(screen.getByRole("group", { name: "Edit Socks" })).toBeTruthy();
    expect(problem()).toBeNull();
  });

  it("shows the Error chip and adds nothing when the save fails", async () => {
    const { user } = setup({
      wrap: (base) => ({ ...base, upsertStaple: () => Promise.reject(new Error("down")) }),
    });
    await loaded();
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "Hat");
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    expect(await screen.findByRole("button", { name: /not saved/i })).toBeTruthy();
    expect(screen.queryByText("Hat saved for future trips.")).toBeNull();
  });
});

describe("phone", () => {
  it("shows the staple count, no cube select, the round add button, and per-cube item counts", async () => {
    setup({ laptop: false });
    await loaded();
    expect(screen.getByText("11 staples")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Cube for the new staple" })).toBeNull();
    expect(within(card("Clothing")).getByText("3 staples")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add staple" })).toBeTruthy();
  });

  it("opens the sheet from a row, with cube chips, a stepper, cadence chips and Done", async () => {
    const { user, source } = setup({ laptop: false, extra: [TEES] });
    await loaded();
    const row = within(rowFor("tops")).getByRole("button", { name: /^Tees/ });
    await user.click(row);
    const dialog = screen.getByRole("dialog", { name: "Tees" });
    const cubes = within(dialog).getByRole("radiogroup", { name: "Cube" });
    expect(
      within(cubes)
        .getAllByRole("radio")
        .map((r) => (r as HTMLInputElement).value),
    ).toEqual(["clothing", "toiletries", "tech", "documents", "misc"]);
    expect(within(cubes).getByRole("radio", { name: "Clothing" })).toHaveProperty("checked", true);
    await user.click(within(cubes).getByRole("radio", { name: "Tech" }));
    await user.click(within(dialog).getByRole("button", { name: /^More / }));
    await user.click(within(dialog).getByRole("button", { name: "per night" }));
    const laundry = within(dialog).getByRole("switch", { name: "Fewer with laundry" });
    expect(laundry.textContent).toContain("On");
    await user.click(laundry);
    expect(laundry.textContent).toContain("Off");
    await waitFor(() =>
      expect(source.staplesSnapshot().find((s) => s.id === "tops")).toMatchObject({
        category: "Tech",
        qty: 2,
        cadence: "per night",
      }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // The row moved to the Tech card, so it is a new element: focus is on the staple's row, not lost.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(rowFor("tops")).getByRole("button", { name: /^Tees/ }),
      ),
    );
  });

  it("explains in the sheet why underwear cannot carry ↻", async () => {
    const { user } = setup({ laptop: false });
    await loaded();
    await user.click(within(rowFor("underwear")).getByRole("button", { name: /^Underwear/ }));
    const dialog = screen.getByRole("dialog", { name: "Underwear" });
    expect(within(dialog).getByRole("switch", { name: "Fewer with laundry" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(dialog).getByText(/stay one per day/)).toBeTruthy();
    await user.click(within(dialog).getByRole("switch", { name: "Pack last" }));
  });

  it("closes on Escape, and removes from the sheet", async () => {
    const removeStaple = vi.fn(async (id: string) =>
      (await memory().listStaples()).filter((s) => s.id !== id),
    );
    const { user } = setup({ laptop: false, removeStaple });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rowFor("sleepwear")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the sheet for a newly added staple in the last used cube", async () => {
    const { user, source } = setup({ laptop: false });
    await loaded();
    await user.click(within(rowFor("last-laptop")).getByRole("button", { name: /^Laptop/ }));
    await user.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Documents" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Done" }));
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "Passport");
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    const dialog = await screen.findByRole("dialog", { name: "Passport" });
    expect(within(dialog).getByRole("radio", { name: "Documents" })).toHaveProperty(
      "checked",
      true,
    );
    expect(source.staplesSnapshot().find((s) => s.name === "Passport")!.category).toBe(
      "Other essentials",
    );
  });

  it("starts the dock as one collapsed bar, on a tall or a short screen", async () => {
    for (const short of [false, true]) {
      const { unmount } = (() => {
        setup({ laptop: false, short });
        return { unmount: cleanup };
      })();
      await loaded();
      const bar = screen.getByRole("button", { name: "Preview a trip" });
      expect(bar.getAttribute("aria-expanded")).toBe("false");
      expect(document.getElementById(bar.getAttribute("aria-controls")!)!.hidden).toBe(true);
      expect(screen.queryByRole("slider")).toBeNull();
      expect(within(screen.getByLabelText("Preview")).queryByRole("status")).toBeNull();
      expect(within(card("Clothing")).queryByText(/items/)).toBeNull();
      expect(rowText("underwear")).not.toContain("→");
      unmount();
    }
  });

  it("expands from the bar into the dock with totals, and turns off from its foot", async () => {
    const { user } = setup({ laptop: false, extra: [TEES] });
    await loaded();
    await previewOn(user, false);
    const bar = screen.getByRole("button", { name: "Preview: 4 nights" });
    expect(bar.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("slider", { name: "Preview a trip of" })).toBeTruthy();
    expect(within(screen.getByLabelText("Preview")).getByRole("status").textContent).toContain(
      "items",
    );
    expect(within(card("Clothing")).getByText("13 items")).toBeTruthy();
    expect(rowText("underwear")).toMatch(/1 per day\s*→\s*5/);
    expect(live().textContent).toMatch(/^Preview on: \d+ items for 4 nights\.$/);
    await user.click(screen.getByRole("button", { name: "Turn off" }));
    expect(
      screen.getByRole("button", { name: "Preview a trip" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(live().textContent).toBe("Preview off.");
    expect(rowText("underwear")).not.toContain("→");
  });

  it("keeps keyboard focus on the bar when Turn off hides the dock", async () => {
    const { user } = setup({ laptop: false });
    await loaded();
    const bar = screen.getByRole("button", { name: "Preview a trip" });
    bar.focus();
    await user.keyboard("{Enter}");
    expect(bar.getAttribute("aria-expanded")).toBe("true");
    // Tab order inside the open dock: slider, laundry switch, Turn off.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Turn off" }));
    await user.keyboard("{Enter}");
    const after = screen.getByRole("button", { name: "Preview a trip" });
    expect(after.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(after);
  });
});

describe("direct Screen revision forwarding", () => {
  it("fails closed for old reads missing metadata without invoking a writer", async () => {
    const write = vi.fn();
    const remove = vi.fn();
    const { user } = setup({
      removeStaple: remove,
      wrap: (base) => ({
        ...base,
        listStaples: async () =>
          (await base.listStaples()).map(({ revision: _revision, ...content }) => {
            void _revision;
            return content;
          }),
        upsertStaple: write,
      }),
    });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.click(screen.getByRole("button", { name: /^More / }));
    expect(screen.getByRole("button", { name: /^More / }).matches(":disabled")).toBe(true);
    expect(
      screen.getByRole("button", { name: "Reload and discard change" }).matches(":disabled"),
    ).toBe(false);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => saveApi.retry());
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it("retries exactly the captured object/token after failure and cannot resurrect a deleted row", async () => {
    const calls: { staple: Staple; expected: Staple["revision"] | null }[] = [];
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => {
          calls.push({ staple, expected });
          if (calls.length === 1) throw Error("offline");
          return base.upsertStaple(staple, expected);
        },
      }),
    });
    await loaded();
    await user.click(within(rowFor("sleepwear")).getByRole("button", { name: /^Sleepwear/ }));
    await user.click(screen.getByRole("button", { name: /^More / }));
    await waitFor(() => expect(saveApi.status).toBe("error"));
    const old = (await source.listStaples()).find((row) => row.id === "sleepwear")!;
    await source.removeStaple(old.id, old.revision!);
    const socks = (await source.listStaples()).find((row) => row.id === "socks")!;
    await source.upsertStaple({ ...socks, qty: 3 }, socks.revision!);
    await act(async () => saveApi.retry());
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].staple).toBe(calls[0].staple);
    expect(calls[1].expected).toBe(calls[0].expected);
    expect(calls[1].expected).toEqual(old.revision);
    expect(calls[1].staple.qty).toBe(2);
    expect((await source.listStaples()).some((row) => row.id === old.id)).toBe(false);
    expect((await source.listStaples()).find((row) => row.id === "socks")!.qty).toBe(3);
  });
  it("explicitly expects absence for a new add", async () => {
    const upsert = vi.fn();
    const { user } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (staple, expected) => {
          upsert(staple, expected);
          return base.upsertStaple(staple, expected);
        },
      }),
    });
    await loaded();
    await user.type(screen.getByRole("textbox", { name: "Staple name" }), "Hat");
    await user.click(screen.getByRole("button", { name: "Add staple" }));
    await waitFor(() =>
      expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ name: "Hat" }), null),
    );
  });
});

describe("row recovery fault injection", () => {
  const open = async (user: ReturnType<typeof userEvent.setup>, id = "sleepwear") => {
    await user.click(within(rowFor(id)).getAllByRole("button")[0]);
    return screen.queryByRole("dialog") ?? screen.getByRole("group", { name: /^Edit / });
  };
  const assertLocked = (editor: HTMLElement, laptop: boolean) => {
    const ui = within(editor);
    const controls = [
      ui.getByRole("textbox", { name: "Name" }),
      ui.getByRole("button", { name: /^More / }),
      ui.getByRole("button", { name: /^Fewer / }),
      ui.getByRole("button", { name: "per day" }),
      ui.getByRole("switch", { name: "Fewer with laundry" }),
      ui.getByRole("switch", { name: "Pack last" }),
      ui.getByRole("button", { name: "Remove" }),
      ...(laptop ? [ui.getByRole("combobox", { name: /^Cube for / })] : ui.getAllByRole("radio")),
    ];
    for (const control of controls) expect(control.matches(":disabled")).toBe(true);
    if (!laptop) expect(ui.getByRole("button", { name: "Done" }).matches(":disabled")).toBe(false);
  };

  it.each([true, false])(
    "natively locks pending edit and removal; exits stay usable (laptop=%s)",
    async (laptop) => {
      const gate = deferred<void>();
      const removeGate = deferred<void>();
      const upsert = vi.fn();
      const remove = vi.fn(async (id: string, expected: NonNullable<Staple["revision"]>) => {
        await removeGate.promise;
        return source.removeStaple(id, expected);
      });
      const { user, source } = setup({
        laptop,
        removeStaple: remove,
        wrap: (base) => ({
          ...base,
          upsertStaple: async (row, token) => {
            upsert(row, token);
            await gate.promise;
            return base.upsertStaple(row, token);
          },
        }),
      });
      await loaded();
      const before = source.staplesSnapshot();
      let editor = await open(user);
      if (!laptop) {
        const nameField = within(editor).getByRole("textbox", { name: "Name" });
        nameField.focus();
        await user.tab();
        expect(document.activeElement).toBe(
          within(editor).getByRole("radio", { name: "Clothing" }),
        );
        await user.tab({ shift: true });
        expect(document.activeElement).toBe(nameField);
      }
      await user.click(within(editor).getByRole("button", { name: /^More / }));
      assertLocked(editor, laptop);
      if (!laptop) {
        const done = within(editor).getByRole("button", { name: "Done" });
        await user.tab();
        expect(document.activeElement).toBe(done);
        await user.tab();
        expect(document.activeElement).toBe(done);
        await user.tab({ shift: true });
        expect(document.activeElement).toBe(done);
      }
      await user.click(within(editor).getByRole("button", { name: /^More / }));
      await user.click(within(editor).getByRole("button", { name: "Remove" }));
      expect(upsert).toHaveBeenCalledTimes(1);
      expect(remove).not.toHaveBeenCalled();
      expect(source.staplesSnapshot()).toEqual(before);
      if (laptop) {
        await user.keyboard("{Escape}");
        expect(screen.queryByRole("group", { name: "Edit Sleepwear" })).toBeNull();
        expect(screen.getByRole("link", { name: "Saved lists" }).getAttribute("href")).toBeTruthy();
      } else {
        await user.click(within(editor).getByRole("button", { name: "Done" }));
        expect(screen.queryByRole("dialog")).toBeNull();
      }
      editor = await open(user, "socks");
      expect(
        within(editor)
          .getByRole("button", { name: /^More / })
          .matches(":disabled"),
      ).toBe(false);
      if (!laptop) await user.keyboard("{Escape}");
      else await user.click(within(rowFor("socks")).getAllByRole("button")[0]);
      await act(async () => gate.resolve());
      await waitFor(() => expect(saveApi.status).toBe("saved"));
      editor = await open(user);
      await user.click(within(editor).getByRole("button", { name: "Remove" }));
      assertLocked(editor, laptop);
      expect(source.staplesSnapshot().find((row) => row.id === "sleepwear")!.qty).toBe(2);
      await act(async () => removeGate.resolve());
      await waitFor(() => expect(rowFor("sleepwear")).toBeNull());
      expect(remove).toHaveBeenCalledWith("sleepwear", expect.objectContaining({ version: 2 }));
    },
  );

  it.each([true, false])(
    "retains failed lock/recovery after unrelated success (laptop=%s)",
    async (laptop) => {
      const { user, source } = setup({
        laptop,
        wrap: (base) => ({
          ...base,
          upsertStaple: async (row, token) => {
            if (row.id === "sleepwear") throw Error("offline");
            return base.upsertStaple(row, token);
          },
        }),
      });
      await loaded();
      let editor = await open(user);
      await user.click(within(editor).getByRole("button", { name: /^More / }));
      await screen.findByText("Couldn’t save. Your change is kept here.");
      assertLocked(editor, laptop);
      expect(within(editor).getByRole("button", { name: "Retry save" }).matches(":disabled")).toBe(
        false,
      );
      await user.keyboard("{Escape}");
      editor = await open(user, "socks");
      await user.click(within(editor).getByRole("button", { name: /^More / }));
      await waitFor(() => expect(saveApi.status).toBe("saved"));
      await user.keyboard("{Escape}");
      editor = await open(user);
      assertLocked(editor, laptop);
      expect(within(editor).getByRole("button", { name: "Retry save" })).toBeTruthy();
      expect(
        within(editor)
          .getByRole("button", { name: "Reload and discard change" })
          .matches(":disabled"),
      ).toBe(false);
      expect(rowText("sleepwear")).toContain("2 per trip");
      expect(source.staplesSnapshot().find((row) => row.id === "sleepwear")!.qty).toBe(1);
      expect(source.staplesSnapshot().find((row) => row.id === "socks")!.qty).toBe(2);
    },
  );

  it.each(["local-first", "global-first"])(
    "retries the same frozen object/token once across %s race",
    async (order) => {
      const gate = deferred<void>();
      const calls: { row: Staple; token: Staple["revision"] | null }[] = [];
      const read = vi.fn();
      const { user, source } = setup({
        wrap: (base) => ({
          ...base,
          listStaples: async () => {
            read();
            return base.listStaples();
          },
          upsertStaple: async (row, token) => {
            calls.push({ row, token });
            if (calls.length === 1) throw Error("offline");
            await gate.promise;
            return base.upsertStaple(row, token);
          },
        }),
      });
      await loaded();
      await open(user);
      await user.click(screen.getByRole("button", { name: /^More / }));
      const retry = await screen.findByRole("button", { name: "Retry save" });
      act(() => {
        if (order === "global-first") saveApi.retry();
        fireEvent.click(retry);
        saveApi.retry();
        fireEvent.click(retry);
        saveApi.retry();
      });
      expect(calls).toHaveLength(2);
      expect(calls[1].row).toBe(calls[0].row);
      expect(calls[1].token).toBe(calls[0].token);
      expect(Object.isFrozen(calls[0].row)).toBe(true);
      expect(Object.isFrozen(calls[0].token)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(
        source.staplesSnapshot().find((row) => row.id === "sleepwear")!.revision!.version,
      ).toBe(1);
      await act(async () => gate.resolve());
      await waitFor(() => expect(saveApi.status).toBe("saved"));
      expect(source.staplesSnapshot().find((row) => row.id === "sleepwear")!).toMatchObject({
        qty: 2,
        revision: { version: 2 },
      });
      expect(screen.getByRole("button", { name: /^More / }).matches(":disabled")).toBe(false);
      expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull();
    },
  );

  it.each(["edit", "delete"])(
    "external same-row %s makes original Retry STALE without any writes",
    async (external) => {
      const calls: { row: Staple; token: Staple["revision"] | null }[] = [];
      const { user, source } = setup({
        wrap: (base) => ({
          ...base,
          upsertStaple: async (row, token) => {
            calls.push({ row, token });
            if (calls.length === 1) throw Error("offline");
            return base.upsertStaple(row, token);
          },
        }),
      });
      await loaded();
      const original = source.staplesSnapshot().find((row) => row.id === "sleepwear")!;
      await open(user);
      await user.click(screen.getByRole("button", { name: /^More / }));
      await screen.findByRole("button", { name: "Retry save" });
      if (external === "delete") await source.removeStaple(original.id, original.revision!);
      else await source.upsertStaple({ ...original, qty: 9, packLast: true }, original.revision!);
      const socks = source.staplesSnapshot().find((row) => row.id === "socks")!;
      await source.upsertStaple({ ...socks, qty: 3 }, socks.revision!);
      const before = source.staplesSnapshot();
      const trips = source.snapshot();
      await user.click(screen.getByRole("button", { name: "Retry save" }));
      await waitFor(() => expect(calls).toHaveLength(2));
      expect(calls).toHaveLength(2);
      expect(calls[1].row).toBe(calls[0].row);
      expect(calls[1].token).toBe(calls[0].token);
      expect(calls[1].token).toEqual(original.revision);
      expect(calls[1].row).toMatchObject({ qty: 2, packLast: false });
      expect(source.staplesSnapshot()).toEqual(before);
      expect(source.snapshot()).toEqual(trips);
      await screen.findByText("This staple changed. Reload to review it.");
      expect(screen.queryByRole("button", { name: "Retry save" })).toBeNull();
      await act(async () => saveApi.retry());
      expect(calls).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: "Reload and discard change" }));
      await waitFor(() => {
        if (external === "delete") expect(rowFor(original.id)).toBeNull();
        else expect(rowText(original.id)).toContain("9 per trip");
      });
      await act(async () => saveApi.retry());
      expect(calls).toHaveLength(2);
      expect(source.staplesSnapshot()).toEqual(before);
      if (external === "edit") {
        await user.click(screen.getByRole("button", { name: /^More / }));
        await waitFor(() => expect(calls).toHaveLength(3));
        expect(calls[2].token).toEqual(before.find((row) => row.id === original.id)!.revision);
        expect(calls[2].token).not.toEqual(calls[0].token);
        expect(calls[2].row).toMatchObject({ qty: 10, packLast: true });
        expect(source.staplesSnapshot().find((row) => row.id === "socks")!.qty).toBe(3);
      }
    },
  );

  it("keeps failed intent locked through reload failure/missing metadata and preserves another local operation", async () => {
    let reads = 0;
    const write = vi.fn();
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        listStaples: async () => {
          reads++;
          if (reads === 2) throw Error("offline read");
          const rows = await base.listStaples();
          return reads === 3
            ? rows.map((row) => (row.id === "sleepwear" ? { ...row, revision: undefined } : row))
            : rows;
        },
        upsertStaple: async (row, token) => {
          write(row, token);
          throw Error("offline");
        },
      }),
    });
    await loaded();
    await open(user);
    await user.click(screen.getByRole("button", { name: /^More / }));
    await within(rowFor("sleepwear")).findByRole("button", { name: "Retry save" });
    await user.keyboard("{Escape}");
    const first = await open(user, "socks");
    await user.click(screen.getByRole("button", { name: /^More / }));
    await within(first).findByRole("button", { name: "Retry save" });
    await user.keyboard("{Escape}");
    await open(user);
    const stored = source.staplesSnapshot().find((row) => row.id === "sleepwear")!;
    await source.upsertStaple({ ...stored, qty: 7 }, stored.revision!);
    await user.click(
      within(rowFor("sleepwear")).getByRole("button", { name: "Reload and discard change" }),
    );
    let retry = await within(rowFor("sleepwear")).findByRole("button", {
      name: "Try reload again",
    });
    expect(retry.matches(":disabled")).toBe(false);
    assertLocked(screen.getByRole("group", { name: "Edit Sleepwear" }), true);
    expect(rowText("sleepwear")).toContain("2 per trip");
    expect(within(rowFor("sleepwear")).queryByRole("button", { name: "Retry save" })).toBeNull();
    await user.click(retry);
    retry = await within(rowFor("sleepwear")).findByRole("button", { name: "Try reload again" });
    assertLocked(screen.getByRole("group", { name: "Edit Sleepwear" }), true);
    expect(rowText("sleepwear")).toContain("2 per trip");
    await user.click(retry);
    await waitFor(() => expect(rowText("sleepwear")).toContain("7 per trip"));
    expect(screen.getByRole("button", { name: /^More / }).matches(":disabled")).toBe(false);
    await user.keyboard("{Escape}");
    const socks = await open(user, "socks");
    assertLocked(socks, true);
    expect(within(socks).getByRole("button", { name: "Retry save" })).toBeTruthy();
    expect(rowText("socks")).toContain("2 per day");
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("retires global Retry after reviewed deletion even while another row prevents global discard", async () => {
    const gate = deferred<void>();
    const write = vi.fn();
    const { user, source } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async (row, token) => {
          write(row, token);
          if (row.id === "sleepwear") throw Error("offline");
          await gate.promise;
          return base.upsertStaple(row, token);
        },
      }),
    });
    await loaded();
    await open(user);
    await user.click(screen.getByRole("button", { name: /^More / }));
    await screen.findByRole("button", { name: "Retry save" });
    const row = source.staplesSnapshot().find((entry) => entry.id === "sleepwear")!;
    await source.removeStaple(row.id, row.revision!);
    await user.keyboard("{Escape}");
    await open(user, "socks");
    await user.click(screen.getByRole("button", { name: /^More / }));
    await user.keyboard("{Escape}");
    await open(user);
    expect(saveApi.pending).toBe(true);
    await user.click(screen.getByRole("button", { name: "Reload and discard change" }));
    await waitFor(() => expect(rowFor("sleepwear")).toBeNull());
    expect(saveApi.status).toBe("error"); // discard could not clear the old failure while Socks was pending.
    expect(write).toHaveBeenCalledTimes(2);
    await act(async () => {
      saveApi.retry();
      saveApi.retry();
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(source.staplesSnapshot().some((entry) => entry.id === "sleepwear")).toBe(false);
    const socks = await open(user, "socks");
    assertLocked(socks, true);
    await act(async () => gate.resolve());
    await waitFor(() => expect(saveApi.status).toBe("saved"));
    expect(source.staplesSnapshot().find((entry) => entry.id === "socks")!.qty).toBe(2);
  });

  it.each(["retry", "discard"])(
    "keeps failed adds recoverable locally with explicit absence (%s)",
    async (recovery) => {
      const calls: { row: Staple; token: Staple["revision"] | null }[] = [];
      const { user, source } = setup({
        wrap: (base) => ({
          ...base,
          upsertStaple: async (row, token) => {
            calls.push({ row, token });
            if (row.name === "Hat" && calls.length === 1) throw Error("offline");
            return base.upsertStaple(row, token);
          },
        }),
      });
      await loaded();
      await user.type(screen.getByRole("textbox", { name: "Staple name" }), "Hat");
      await user.click(screen.getByRole("button", { name: "Add staple" }));
      await waitFor(() => expect(saveApi.status).toBe("error"));
      const id = calls[0].row.id;
      expect(calls[0].token).toBeNull();
      await open(user, "socks");
      await user.click(screen.getByRole("button", { name: /^More / }));
      await waitFor(() => expect(saveApi.status).toBe("saved"));
      await user.keyboard("{Escape}");
      const editor = await open(user, id);
      assertLocked(editor, true);
      expect(source.staplesSnapshot().some((row) => row.id === id)).toBe(false);
      await user.click(
        screen.getByRole("button", {
          name: recovery === "retry" ? "Retry save" : "Reload and discard change",
        }),
      );
      if (recovery === "retry") {
        await waitFor(() => expect(calls).toHaveLength(3));
        expect(calls[2].row).toBe(calls[0].row);
        expect(calls[2].token).toBeNull();
        expect(source.staplesSnapshot().find((row) => row.id === id)).toMatchObject({
          name: "Hat",
          revision: { version: 1 },
        });
      } else {
        await waitFor(() => expect(rowFor(id)).toBeNull());
        await act(async () => saveApi.retry());
        expect(calls).toHaveLength(2);
        expect(source.staplesSnapshot().some((row) => row.id === id)).toBe(false);
      }
    },
  );
});

describe("inline Escape listener lifecycle", () => {
  it("respects the recovery dialog, returns focus without scrolling, and cleans up on close/phone/unmount", async () => {
    const { user, setLaptop } = setup({
      wrap: (base) => ({
        ...base,
        upsertStaple: async () => {
          throw Error("offline");
        },
      }),
    });
    await loaded();
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const row = within(rowFor("sleepwear")).getAllByRole("button")[0];
    const focus = vi.spyOn(row, "focus");
    const keyListeners = () =>
      add.mock.calls
        .filter(([type, , capture]) => type === "keydown" && capture !== true)
        .map(([, fn]) => fn);
    expect(keyListeners()).toHaveLength(0);
    await user.click(row);
    const first = keyListeners()[0];
    expect(first).toBeTypeOf("function");
    await user.click(screen.getByRole("button", { name: /^More / }));
    await screen.findByRole("button", { name: "Retry save" });
    await user.click(screen.getByRole("button", { name: /not saved/i }));
    expect(screen.getByRole("dialog", { name: "Couldn’t save" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("group", { name: "Edit Sleepwear" })).toBeTruthy();
    expect(remove.mock.calls.some(([type, fn]) => type === "keydown" && fn === first)).toBe(false);
    await user.click(row); // close the inline editor
    expect(remove).toHaveBeenCalledWith("keydown", first);
    await user.click(row);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    await user.click(row);
    const beforePhone = keyListeners().at(-1);
    act(() => setLaptop(false));
    expect(remove).toHaveBeenCalledWith("keydown", beforePhone);
    const count = keyListeners().length;
    expect(screen.getByRole("dialog", { name: "Sleepwear" })).toBeTruthy();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^More / }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(keyListeners()).toHaveLength(count);
    act(() => setLaptop(true));
    await user.click(row);
    const beforeUnmount = keyListeners().at(-1);
    cleanup();
    expect(remove).toHaveBeenCalledWith("keydown", beforeUnmount);
  });
});

describe("failed removal recovery", () => {
  it("locks a failed phone removal, retries the same original token, and reviews a conflicting writer", async () => {
    const tokens: NonNullable<Staple["revision"]>[] = [];
    const remove = vi.fn(async (id: string, token: NonNullable<Staple["revision"]>) => {
      tokens.push(token);
      if (tokens.length === 1) throw Error("offline");
      return source.removeStaple(id, token);
    });
    const { user, source } = setup({ laptop: false, removeStaple: remove });
    await loaded();
    const original = source.staplesSnapshot().find((row) => row.id === "sleepwear")!;
    await user.click(within(rowFor(original.id)).getAllByRole("button")[0]);
    const dialog = screen.getByRole("dialog", { name: original.name });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    const retry = await within(dialog).findByRole("button", { name: "Retry save" });
    await user.click(screen.getByRole("button", { name: /not saved/i }));
    const otherDialog = screen.getByRole("dialog", { name: "Couldn’t save" });
    await user.tab();
    expect(document.activeElement).toBe(within(otherDialog).getByRole("button", { name: "Retry" }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(
      within(otherDialog).getByRole("button", { name: "Dismiss" }),
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Couldn’t save" })).toBeNull();
    expect(screen.getByRole("dialog", { name: original.name })).toBe(dialog);
    within(dialog).getByRole("heading", { name: original.name }).focus();
    await user.tab();
    expect(document.activeElement).toBe(retry);
    await user.tab();
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Reload and discard change" }),
    );
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Done" }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Reload and discard change" }),
    );
    expect(within(dialog).getByRole("button", { name: "Remove" }).matches(":disabled")).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Done" }).matches(":disabled")).toBe(false);
    expect(rowFor(original.id)).not.toBeNull();
    await source.upsertStaple({ ...original, qty: 8 }, original.revision!);
    const before = source.staplesSnapshot();
    await user.click(retry);
    await within(dialog).findByText("This staple changed. Reload to review it.");
    expect(tokens).toHaveLength(2);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[0]).toEqual(original.revision);
    expect(source.staplesSnapshot()).toEqual(before);
    await act(async () => saveApi.retry());
    expect(tokens).toHaveLength(2);
    await user.click(within(dialog).getByRole("button", { name: "Reload and discard change" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Remove" }).matches(":disabled")).toBe(
        false,
      ),
    );
    expect(rowText(original.id)).toContain("8 per trip");
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rowFor(original.id)).toBeNull());
    expect(tokens[2]).toEqual(before.find((row) => row.id === original.id)!.revision);
    expect(tokens[2]).not.toEqual(tokens[0]);
  });
});

describe("a conflict with another tab", () => {
  async function conflicted(laptop: boolean) {
    const app = setup({ laptop });
    await loaded();
    const original = app.source.staplesSnapshot().find((row) => row.id === "sleepwear")!;
    await app.source.upsertStaple({ ...original, qty: 9 }, original.revision!);
    await app.user.click(within(rowFor("sleepwear")).getAllByRole("button")[0]);
    await app.user.click(screen.getByRole("button", { name: /^More / }));
    await screen.findByText("This staple changed. Reload to review it.");
    await app.user.keyboard("{Escape}");
    return app;
  }

  it.each([true, false])("says so on the closed row (laptop: %s)", async (laptop) => {
    await conflicted(laptop);
    const row = rowFor("sleepwear");
    expect(within(row).getByText("This staple changed. Reload to review it.")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Reload and discard change" })).toBeTruthy();
  });

  it.each([true, false])(
    "offers a reload from the header instead of a dead Retry (laptop: %s)",
    async (laptop) => {
      const { user } = await conflicted(laptop);
      await user.click(screen.getByRole("button", { name: /not saved/i }));
      const sheet = screen.getByRole("dialog", { name: "Couldn’t save" });
      expect(within(sheet).queryByRole("button", { name: "Retry" })).toBeNull();
      expect(within(sheet).getByText(/changed somewhere else/)).toBeTruthy();
      await user.click(within(sheet).getByRole("button", { name: "Reload and discard change" }));
      await waitFor(() => expect(rowText("sleepwear")).toContain("9 per trip"));
      expect(within(rowFor("sleepwear")).queryByText(/This staple changed/)).toBeNull();
      expect(screen.queryByRole("button", { name: /not saved/i })).toBeNull();
    },
  );
});

it("gives the recovery buttons the app's 44px target and a styled shape", () => {
  const css = readFileSync("src/features/staples/Staples.module.css", "utf8");
  const rule = /\.recovery button \{([^}]*)\}/.exec(css)![1];
  expect(rule).toContain("min-height: 44px");
  expect(rule).toContain("border-radius: 999px");
  // Ink on paper passes contrast in every scheme; the accent does not.
  expect(/\.recovery p \{([^}]*)\}/.exec(css)![1]).toContain("color: var(--ink)");
});
