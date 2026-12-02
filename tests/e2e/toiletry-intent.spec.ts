import { writeFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { Pool } from "pg";
import { ownerEmailFor, signInAsOwner } from "./helpers/auth";
import { E2E_DATABASE_URL } from "./helpers/database";
import { DEVICE, phoneHomeLayout } from "./helpers/device";
import { expectPacking, openCube } from "./helpers/packing";
import { serverActionId } from "./helpers/server-action";

// #553: a Bathroom-item add that commits but whose reply is lost must not add a second item on Retry. The real server action
// writes to the e2e Postgres; the harness lets the request reach the server (route.fetch) and then hands the browser a network
// failure instead of the reply. That loss is simulated, not a physical transport failure. Runs on the phone project (WebKit,
// iPhone 15) and on desktop Chromium at the phone layout's 700x900 (phoneHomeLayout), not at 1440.
const NOW = new Date("2026-10-16T12:00:00");
test.beforeEach(async ({ page }) => {
  await phoneHomeLayout(page);
});

async function openSanDiego(page: Page) {
  await page.clock.setFixedTime(NOW);
  await signInAsOwner(page);
  await page.getByRole("link", { name: "Continue packing: San Diego" }).click();
  await expectPacking(page);
}

/** Read-only rows of the e2e database for one owner, trip and intent (bound parameters; the synthetic fixture only). */
async function committed(ownerId: string, tripId: string, intentId: string) {
  const pool = new Pool({ connectionString: E2E_DATABASE_URL, max: 1 });
  try {
    const rows = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows;
    return {
      receipts: await rows(
        `SELECT owner_id, trip_id, intent_id, original_name, original_qty, original_pack_last, original_scope
         FROM toiletry_creation_receipts WHERE intent_id = $1`,
        [intentId],
      ),
      items: await rows(
        `SELECT semantic_id, name, qty FROM trip_items WHERE trip_id = $1 AND owner_id = $2 AND name = 'Native wash'`,
        [tripId, ownerId],
      ),
      staples: await rows(
        `SELECT semantic_id, name, qty FROM staples WHERE owner_id = $1 AND name = 'Native wash'`,
        [ownerId],
      ),
    };
  } finally {
    await pool.end();
  }
}

test(
  "a lost reply then Retry adds one item; the frozen sheet is natively disabled and keeps focus",
  DEVICE,
  async ({ page }) => {
    const ownerId = `e2e-${ownerEmailFor(test.info().project.name)}`;
    const action = serverActionId("src/features/trips/trip-actions.ts", "addToiletryItemAction");
    const sent: { action: string; body: string }[] = [];
    let lose = true;
    let releaseReply!: () => void;
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    await page.route("**/*", async (route: Route) => {
      const request = route.request();
      if (request.headers()["next-action"] !== action) return route.fallback();
      sent.push({ action, body: request.postData() ?? "" });
      if (!lose) return route.fallback();
      lose = false;
      await route.fetch(); // reaches the server; an HTTP 200 alone proves nothing, the database read below does
      await replyGate;
      await route.abort("failed");
    });
    await openSanDiego(page);
    await openCube(page, "Toiletries");
    await page.getByRole("button", { name: "＋ Add a Bathroom item" }).click();
    const sheet = page.getByRole("dialog", { name: "Add a Bathroom item" });
    await sheet.getByLabel("Item name").fill("Native wash");
    await sheet.getByLabel("Quantity").fill("2");
    await sheet.getByRole("radio", { name: /Remember for future trips/ }).check();
    await sheet.getByLabel("Item name").press("Enter");
    const focusRecord: unknown[] = [];
    async function recordFocus(stage: string) {
      const state = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        return {
          tag: active?.tagName,
          html: active?.outerHTML,
          inside: Boolean(active?.closest('[role="dialog"]')),
          disabled: Boolean(active?.matches(":disabled")),
        };
      });
      focusRecord.push({ stage, ...state });
      writeFileSync(test.info().outputPath("focus.json"), JSON.stringify(focusRecord, null, 2));
      expect({ inside: state.inside, disabled: state.disabled }, stage).toEqual({
        inside: true,
        disabled: false,
      });
    }
    await expect(sheet.getByLabel("Item name")).toBeDisabled();
    await recordFocus("pending before first Tab");
    for (let press = 0; press < 8; press += 1) {
      await page.keyboard.press(press % 3 === 2 ? "Shift+Tab" : "Tab");
      await recordFocus(`pending traversal ${press}`);
    }
    releaseReply();
    await expect(sheet.getByText(/Couldn’t confirm this item was added/)).toBeVisible();
    await recordFocus("failure before first Tab");
    expect(sent).toHaveLength(1);

    // The first request committed: its receipt, one item and one Staple are in the database before any Retry.
    const [tripId, intent] = JSON.parse(sent[0].body) as [string, Record<string, unknown>];
    expect(intent).toEqual({
      intentId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      name: "Native wash",
      qty: 2,
      packLast: false,
      scope: "remember",
    });
    const intentId = String(intent.intentId);
    const first = await committed(ownerId, tripId, intentId);
    writeFileSync(
      test.info().outputPath("before-retry.json"),
      JSON.stringify({ ownerId, request: sent[0], rows: first }, null, 1),
    );
    expect(first.receipts).toEqual([
      {
        owner_id: ownerId,
        trip_id: tripId,
        intent_id: intentId,
        original_name: "Native wash",
        original_qty: 2,
        original_pack_last: false,
        original_scope: "remember",
      },
    ]);
    expect(first.items).toHaveLength(1);
    expect(first.staples).toHaveLength(1);

    for (const control of [
      sheet.getByLabel("Item name"),
      sheet.getByLabel("Quantity"),
      sheet.getByRole("radio", { name: /This trip only/ }),
      sheet.getByRole("radio", { name: /Remember for future trips/ }),
      sheet.getByRole("switch", { name: "Pack last" }),
      sheet.getByRole("button", { name: "Add toiletry item" }),
    ])
      await expect(control).toBeDisabled();
    // Tab stays inside the sheet and never lands on a disabled control.
    const retry = sheet.getByRole("button", { name: "Retry adding" });
    for (let press = 0; press < 8; press += 1) {
      await page.keyboard.press(press % 3 === 2 ? "Shift+Tab" : "Tab");
      await recordFocus(`failure traversal ${press}`);
    }
    expect(sent).toHaveLength(1);

    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(sheet).toHaveCount(0);
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toBe(sent[0].body);
    const after = await committed(ownerId, tripId, intentId);
    writeFileSync(test.info().outputPath("after-retry.json"), JSON.stringify(after, null, 1));
    expect(after).toEqual(first);
    await expect(page.locator("[data-item-id]").filter({ hasText: "Native wash" })).toHaveCount(1);
    await page.reload();
    await expectPacking(page);
    await openCube(page, "Toiletries");
    await expect(page.locator("[data-item-id]").filter({ hasText: "Native wash" })).toHaveCount(1);
    const reloaded = await committed(ownerId, tripId, intentId);
    writeFileSync(test.info().outputPath("after-reload.json"), JSON.stringify(reloaded, null, 2));
    expect(reloaded).toEqual(first);
  },
);
