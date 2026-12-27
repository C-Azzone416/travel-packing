// @vitest-environment jsdom
// #553: the Add Bathroom item sheet freezes one creation intent before its first request. Its own Retry and the top-bar
// Retry send exactly that intent, one at a time; a new opening is a new intent; an old reply cannot touch a successor.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useEffect, type ReactNode } from "react";
import { SaveStatusProvider, useSaveStatus } from "@/components/shell/SaveStatus";
import { ToastProvider } from "@/components/ui/Toast";
import { TripsSourceProvider } from "@/features/trips/TripsSourceProvider";
import {
  createMemoryTripsSource,
  TripsSourceError,
  type TripChange,
  type TripsSource,
} from "@/features/trips/trips-source";
import { sampleLifecycleState } from "@/features/trips/fixtures";
import { TripScreen } from "./TripScreen";

vi.mock("next/navigation", () => ({
  usePathname: () => "/trips/san-diego",
  useRouter: () => ({ push: vi.fn() }),
}));
let status: ReturnType<typeof useSaveStatus>;
function Observe() {
  const api = useSaveStatus();
  useEffect(() => {
    status = api;
  }, [api]);
  return null;
}
function Shell({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <SaveStatusProvider>
        <Observe />
        {children}
      </SaveStatusProvider>
    </ToastProvider>
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const fixture = () =>
  createMemoryTripsSource(sampleLifecycleState(), { now: () => 1, today: () => "2026-10-16" });
type Add = TripsSource["addToiletryItem"];
const sheet = () => screen.getByRole("dialog", { name: "Add a Bathroom item" });
const button = (name: string | RegExp) => within(sheet()).getByRole("button", { name });
const field = (label: string) => within(sheet()).getByLabelText(label) as HTMLInputElement;
const UNSURE = /Couldn’t confirm this item was added/;
const FINAL = "Couldn’t complete this request. Close and review your list before adding again.";
const washes = (base: ReturnType<typeof fixture>) =>
  base
    .snapshot()
    .trips.find((trip) => trip.id === "san-diego")!
    .items.filter((row) => row.name === "Face wash");

async function render_(source: TripsSource) {
  render(
    <TripsSourceProvider source={source}>
      <TripScreen tripId="san-diego" />
    </TripsSourceProvider>,
    { wrapper: Shell },
  );
  await screen.findByRole("heading", { name: "Pack mode", level: 1 });
}
async function openSheet() {
  const rail = within(screen.getByRole("navigation", { name: "Cubes" }));
  fireEvent.click(rail.getByRole("button", { name: /^Toiletries/ }));
  fireEvent.click(await screen.findByRole("button", { name: "＋ Add a Bathroom item" }));
  await screen.findByRole("dialog", { name: "Add a Bathroom item" });
}
function fill(name = " Face wash ", qty = "2") {
  fireEvent.change(field("Item name"), { target: { value: name } });
  fireEvent.change(field("Quantity"), { target: { value: qty } });
  fireEvent.click(within(sheet()).getByRole("radio", { name: /Remember for future trips/ }));
  fireEvent.click(within(sheet()).getByRole("switch", { name: "Pack last" }));
}
const submit = () => fireEvent.submit(sheet().querySelector("form")!);
/** Every control that shapes the request carries a native disabled attribute (the modal's Tab loop skips those). */
function frozen() {
  const controls = [
    field("Item name"),
    field("Quantity"),
    ...within(sheet()).getAllByRole("radio"),
    within(sheet()).getByRole("switch", { name: "Pack last" }),
    button("Add toiletry item"),
  ];
  expect(controls).toHaveLength(6);
  for (const control of controls) expect(control.hasAttribute("disabled")).toBe(true);
}
const EXPECTED = {
  intentId: expect.stringMatching(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ),
  name: "Face wash",
  qty: 2,
  packLast: true,
  scope: "remember",
};

describe("Add Bathroom item creation intent (#553)", () => {
  it("freezes one canonical intent before the first request; same-task submits send once", async () => {
    const base = fixture();
    const gate = deferred<TripChange>();
    const add = vi.fn<Add>(() => gate.promise);
    await render_({ ...base, addToiletryItem: add });
    await openSheet();
    fill();
    act(() => {
      submit();
      submit();
      fireEvent.click(button("Add toiletry item"));
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][0]).toBe("san-diego");
    expect(add.mock.calls[0][1]).toEqual(EXPECTED);
    expect(Object.keys(add.mock.calls[0][1]).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(Object.isFrozen(add.mock.calls[0][1])).toBe(true);
    frozen();
    await act(async () =>
      gate.resolve(await base.addToiletryItem("san-diego", add.mock.calls[0][1])),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(washes(base)).toHaveLength(1);
  });

  for (const order of ["local-global", "global-local"] as const) {
    it(`${order}: both Retries in one task reuse the exact intent and send one request`, async () => {
      const base = fixture();
      const gate = deferred<TripChange>();
      const add = vi
        .fn<Add>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementationOnce(() => gate.promise);
      await render_({ ...base, addToiletryItem: add });
      await openSheet();
      fill();
      submit();
      await within(sheet()).findByText(UNSURE);
      frozen();
      expect(field("Item name").value).toBe(" Face wash ");
      const retry = button("Retry adding");
      act(() => {
        if (order === "local-global") {
          fireEvent.click(retry);
          status.retry();
        } else {
          status.retry();
          fireEvent.click(retry);
        }
        status.retry();
        fireEvent.click(retry);
      });
      expect(add).toHaveBeenCalledTimes(2);
      expect(add.mock.calls[1][1]).toBe(add.mock.calls[0][1]);
      expect(add.mock.calls[1][0]).toBe("san-diego");
      frozen();
      await act(async () =>
        gate.resolve(await base.addToiletryItem("san-diego", add.mock.calls[0][1])),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(add).toHaveBeenCalledTimes(2);
      expect(washes(base)).toHaveLength(1);
      expect(status.status).not.toBe("error");
      expect(screen.queryByText(UNSURE)).toBeNull();
    });
  }

  it("a committed add whose reply is lost is replayed by Retry: one item and one Staple", async () => {
    const base = fixture();
    const staples = base.staplesSnapshot().length;
    let lose = true;
    const add = vi.fn<Add>(async (id, item) => {
      const change = await base.addToiletryItem(id, item);
      if (lose) {
        lose = false;
        throw new Error("reply lost");
      }
      return change;
    });
    await render_({ ...base, addToiletryItem: add });
    await openSheet();
    fill();
    submit();
    await within(sheet()).findByText(UNSURE);
    expect(washes(base)).toHaveLength(1);
    act(() => status.retry());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(add.mock.calls[1][1]).toBe(add.mock.calls[0][1]);
    expect(washes(base)).toHaveLength(1);
    expect(base.staplesSnapshot()).toHaveLength(staples + 1);
  });

  it.each(["STALE", "INVALID_INPUT", "NOT_FOUND", "REJECTED"])(
    "%s offers no Retry, uses the cautious copy, and the top-bar Retry sends nothing",
    async (code) => {
      const base = fixture();
      const add = vi.fn<Add>().mockRejectedValue(new TripsSourceError(code));
      await render_({ ...base, addToiletryItem: add });
      await openSheet();
      fill();
      submit();
      expect((await within(sheet()).findByRole("alert")).textContent).toContain(FINAL);
      expect(within(sheet()).queryByRole("button", { name: "Retry adding" })).toBeNull();
      frozen();
      act(() => status.retry());
      submit();
      expect(add).toHaveBeenCalledTimes(1);
      fireEvent.click(button("Close"));
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each([
    ["", "Enter a whole number from 1 to 999."],
    ["0", "Enter a whole number from 1 to 999."],
    ["1.5", "Enter a whole number from 1 to 999."],
    ["1000", "Enter a whole number from 1 to 999."],
  ])("quantity %j is refused locally: no intent, no request, still editable", async (qty, copy) => {
    const add = vi.fn<Add>();
    await render_({ ...fixture(), addToiletryItem: add });
    await openSheet();
    fill("Face wash", qty);
    submit();
    expect(within(sheet()).getByRole("alert").textContent).toBe(copy);
    expect(field("Quantity").getAttribute("aria-invalid")).toBe("true");
    expect(field("Quantity").disabled).toBe(false);
    fireEvent.change(field("Item name"), { target: { value: "   " } });
    submit();
    expect(within(sheet()).getByText("Enter a name.")).toBeTruthy();
    expect(add).not.toHaveBeenCalled();
    fireEvent.change(field("Item name"), { target: { value: "Face wash" } });
    fireEvent.change(field("Quantity"), { target: { value: "3" } });
    expect(within(sheet()).queryByRole("alert")).toBeNull();
  });

  it("closing retires the intent: top-bar Retry sends nothing, and a new opening is a new intent", async () => {
    const base = fixture();
    const add = vi.fn<Add>(base.addToiletryItem).mockRejectedValueOnce(new Error("offline"));
    await render_({ ...base, addToiletryItem: add });
    await openSheet();
    fill();
    submit();
    await within(sheet()).findByText(UNSURE);
    fireEvent.keyDown(sheet(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => status.retry());
    expect(add).toHaveBeenCalledTimes(1);
    await openSheet();
    expect(field("Item name").value).toBe("");
    expect(field("Item name").disabled).toBe(false);
    fill();
    submit();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1][1]).toEqual(EXPECTED);
    expect(add.mock.calls[1][1].intentId).not.toBe(add.mock.calls[0][1].intentId);
  });

  for (const outcome of ["success", "failure"] as const) {
    it(`a late ${outcome} of a closed opening cannot close, alert or unlock its successor`, async () => {
      const base = fixture();
      const gate = deferred<TripChange>();
      const add = vi.fn<Add>(() => gate.promise);
      await render_({ ...base, addToiletryItem: add });
      await openSheet();
      fill();
      submit();
      fireEvent.click(within(sheet()).getByRole("button", { name: "Close dialog" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await openSheet();
      fireEvent.change(field("Item name"), { target: { value: "Soap" } });
      await act(async () => {
        if (outcome === "success")
          gate.resolve(await base.addToiletryItem("san-diego", add.mock.calls[0][1]));
        else gate.reject(new Error("offline"));
      });
      expect(sheet()).toBeTruthy();
      expect(field("Item name").value).toBe("Soap");
      expect(field("Item name").disabled).toBe(false);
      expect(within(sheet()).queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("dialog", { name: /bag/i })).toBeNull();
      act(() => status.retry());
      expect(add).toHaveBeenCalledTimes(1);
      // The successor is its own intent.
      add.mockImplementation(base.addToiletryItem);
      submit();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(add.mock.calls[1][1].intentId).not.toBe(add.mock.calls[0][1].intentId);
      expect(add.mock.calls[1][1].name).toBe("Soap");
    });
  }
});
