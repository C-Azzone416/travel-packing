// Creation receipts for Bathroom items (#553). Both steps run inside the owner's transaction, after the trip lock.

import { and, eq } from "drizzle-orm";
import * as schema from "../db/schema";
import { fail } from "./result";
import { refuse, type OwnerScope } from "./run";

const receipts = schema.toiletryCreationReceipts;

export interface ToiletryIntent {
  tripId: string;
  intentId: string;
  name: string;
  qty: number;
  packLast: boolean;
  scope: "this-trip" | "remember";
}

export const toiletryReceipts = {
  /**
   * True when this owner's intent already committed: the caller must then write nothing. The same id with another trip
   * or different content is STALE, before any write and without revealing what the first request was.
   */
  async committed(scope: OwnerScope, intent: ToiletryIntent): Promise<boolean> {
    const [receipt] = await scope.db
      .select()
      .from(receipts)
      .where(and(eq(receipts.ownerId, scope.ownerId), eq(receipts.intentId, intent.intentId)))
      .limit(1);
    if (!receipt) return false;
    if (
      receipt.tripId !== intent.tripId ||
      receipt.name !== intent.name ||
      receipt.qty !== intent.qty ||
      receipt.packLast !== intent.packLast ||
      receipt.scope !== intent.scope
    )
      refuse(fail("STALE"));
    return true;
  },
  /** Written in the same transaction as the item (and Staple), so a rollback removes all of them together. */
  async record(scope: OwnerScope, intent: ToiletryIntent): Promise<void> {
    const { tripId, intentId, name, qty, packLast } = intent;
    const row = { ownerId: scope.ownerId, tripId, intentId, name, qty, packLast };
    await scope.db.insert(receipts).values({ ...row, scope: intent.scope });
  },
};
