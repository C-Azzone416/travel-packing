// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MoreMenu } from "./MoreMenu";

function setup(props: Partial<React.ComponentProps<typeof MoreMenu>> = {}) {
  const quick = vi.fn();
  const archive = vi.fn();
  const remove = vi.fn();
  const user = userEvent.setup();
  render(
    <>
      <button type="button">before</button>
      <MoreMenu
        subject="San Diego"
        items={[
          { key: "quick", label: "Quick view", onSelect: quick },
          { key: "copy", label: "Copy trip", href: "/trips/new?copy=x" },
          { key: "archive", label: "Archive", onSelect: archive },
          { key: "remove", label: "Remove", danger: true, onSelect: remove },
        ]}
        {...props}
      />
      <button type="button">after</button>
    </>,
  );
  return { user, quick, archive, remove };
}

const button = () => screen.getByRole("button", { name: "More actions for San Diego" });
const items = () => screen.getAllByRole("menuitem");

describe("MoreMenu", () => {
  it("is a named disclosure button that opens a named menu, in the order given, Remove after a divider", async () => {
    const { user } = setup();
    expect(button().getAttribute("aria-haspopup")).toBe("menu");
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(button());
    expect(button().getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu", { name: "Actions for San Diego" });
    expect(button().getAttribute("aria-controls")).toBe(menu.id);
    expect(items().map((item) => item.textContent)).toEqual([
      "Quick view",
      "Copy trip",
      "Archive",
      "Remove",
    ]);
    const children = [...menu.children].map((node) => node.getAttribute("role"));
    expect(children).toEqual(["menuitem", "menuitem", "menuitem", "separator", "menuitem"]);
    expect(items()[3].className).toContain("danger");
    expect(items()[1].getAttribute("href")).toBe("/trips/new?copy=x");
  });

  it("opens on the first item with Enter, Space or ArrowDown, and on the last with ArrowUp", async () => {
    const { user } = setup();
    for (const key of ["{Enter}", " ", "{ArrowDown}"]) {
      button().focus();
      await user.keyboard(key);
      await vi.waitFor(() => expect(document.activeElement).toBe(items()[0]));
      await user.keyboard("{Escape}");
    }
    button().focus();
    await user.keyboard("{ArrowUp}");
    await vi.waitFor(() => expect(document.activeElement).toBe(items()[3]));
  });

  it("moves with the arrow keys (wrapping) and jumps with Home and End", async () => {
    const { user } = setup();
    button().focus();
    await user.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(document.activeElement).toBe(items()[0]));
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(items()[2]);
    await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
    expect(document.activeElement).toBe(items()[3]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items()[0]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(items()[3]);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(items()[0]);
  });

  it("Escape closes it and returns focus to the button; Tab closes it and moves on", async () => {
    const { user } = setup();
    await user.click(button());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
    await user.click(button());
    await vi.waitFor(() => expect(document.activeElement).toBe(items()[0]));
    await user.keyboard("{Tab}");
    expect(screen.queryByRole("menu")).toBeNull();
    // Tab straight from the button (before focus has moved into the menu) closes it too.
    button().focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Tab}");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Escape from a focused menu item closes the menu and returns focus to the button", async () => {
    const { user } = setup();
    await user.click(button());
    await vi.waitFor(() => expect(document.activeElement).toBe(items()[0]));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items()[1]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("a click outside closes it", async () => {
    const { user } = setup();
    await user.click(button());
    await user.click(screen.getByRole("button", { name: "after" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("choosing an item closes the menu, puts focus on the button, then acts", async () => {
    const { user, archive, remove, quick } = setup();
    await user.click(button());
    await user.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(archive).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
    await user.click(button());
    await user.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(remove).toHaveBeenCalledOnce();
    await user.click(button());
    await vi.waitFor(() => expect(document.activeElement).toBe(items()[0]));
    await user.keyboard("{Enter}");
    expect(quick).toHaveBeenCalledOnce();
  });

  it("closes when its own button is clicked again, and a link item just closes it", async () => {
    const { user } = setup();
    await user.click(button());
    await user.click(button());
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(button());
    const link = screen.getByRole("menuitem", { name: "Copy trip" });
    // jsdom cannot navigate to the copy page. Keep the real click and menu close.
    link.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await user.click(link);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("can be disabled while a save is in flight", async () => {
    setup({ disabled: true });
    expect((button() as HTMLButtonElement).disabled).toBe(true);
  });

  it("has no divider when there is no danger item", async () => {
    const { user } = setup({ items: [{ key: "quick", label: "Quick view", onSelect: () => {} }] });
    await user.click(button());
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("preserves order within each group when links and actions are interleaved", async () => {
    const remove = vi.fn();
    const { user } = setup({
      items: [
        { key: "discard", label: "Discard", onSelect: vi.fn(), danger: true },
        { key: "copy", label: "Copy trip", href: "/trips/new?copy=x" },
        { key: "remove", label: "Remove", onSelect: remove, danger: true },
        { key: "archive", label: "Archive", onSelect: vi.fn(), danger: false },
      ],
    });
    await user.click(button());
    expect([...screen.getByRole("menu").children].map((node) => node.textContent)).toEqual([
      "Copy trip",
      "Archive",
      "",
      "Discard",
      "Remove",
    ]);
    expect(screen.getByRole("separator").nextElementSibling).toBe(items()[2]);
    await user.click(items()[3]);
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("MoreMenu placement", () => {
  function place(buttonTop: number, tabBarTop: number, panelHeight: number) {
    vi.stubGlobal("innerHeight", 844);
    const bar = document.createElement("nav");
    bar.className = "bottom-nav";
    bar.style.position = "fixed";
    bar.getBoundingClientRect = () => ({ top: tabBarTop }) as DOMRect;
    document.body.appendChild(bar);
    const rect = HTMLElement.prototype.getBoundingClientRect;
    const position = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute("aria-haspopup")
          ? ({ top: buttonTop, bottom: buttonTop + 44 } as DOMRect)
          : rect.call(this);
      });
    const height = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute("role") === "menu" ? panelHeight : 0;
      });
    onTestFinished(() => {
      bar.remove();
      position.mockRestore();
      height.mockRestore();
      vi.unstubAllGlobals();
    });
  }

  // Scenario, button top (44px tall), fixed tab bar top, panel height, opens up, max height.
  it.each([
    ["ample space below", 100, 788, 220, false, 636],
    ["an exact fit below", 516, 788, 220, false, 220],
    ["equal room on both sides", 210, 464, 400, false, 202],
    ["a fixed bar in the way", 704, 788, 220, true, 696],
    ["a long list that must scroll", 200, 400, 500, true, 192],
    ["less than the minimum height", 100, 248, 300, false, 120],
  ] as const)(
    "sets the direction and height with %s",
    async (_scenario, buttonTop, tabBarTop, height, up, max) => {
      place(buttonTop, tabBarTop, height);
      const { user } = setup();
      await user.click(button());
      const menu = screen.getByRole("menu");
      expect(menu.classList.contains("up")).toBe(up);
      expect(menu.style.maxHeight).toBe(`${max}px`);
    },
  );
});
