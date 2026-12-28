// "Delete unsent reports" must never claim more than it did, and a report the person asked to delete must never be sent because the
// delete failed. Two things live here:
//   - deleteQueued: what a delete really came to. The SDK's clear() resolves only once the delete is committed; when it rejects, the
//     reports may all still be there, so the outbox is read again and only an empty one counts as deleted.
//   - the mark: "a delete was asked for and is not confirmed yet", per account. It is made BEFORE the delete and removed only after a
//     confirmed one. While it is there nothing of that account's is sent, in this tab, in another one or after a reload.
// The mark is the account's opaque outbox key (already the name of its database) and nothing else: no note, no credential. It is in
// localStorage because the storage that just failed is IndexedDB, and because every tab can read it at the moment it would send.
// feedback-unsent-delete

import type { DurableFeedback } from "@masra91/framebriar/browser/durable-feedback";

/** "kept": the reports are still on this device. "unknown": this browser cannot say whether they are. */
export type DeleteFailure = "kept" | "unknown";
export type DeleteOutcome = "deleted" | DeleteFailure;

const PREFIX = "feedback-delete-pending-";
export const deleteMarkName = (outboxKey: string) => `${PREFIX}${outboxKey}`;

/** Marks this browser would not store. They still hold for this page. */
const unstored = new Set<string>();

export function markDelete(outboxKey: string): void {
  try {
    window.localStorage.setItem(deleteMarkName(outboxKey), "1");
  } catch {
    unstored.add(outboxKey);
  }
}

export function unmarkDelete(outboxKey: string): void {
  unstored.delete(outboxKey);
  try {
    window.localStorage.removeItem(deleteMarkName(outboxKey));
  } catch {
    /* nothing could be stored, so nothing is left */
  }
}

export function deletePending(outboxKey: string): boolean {
  if (unstored.has(outboxKey)) return true;
  try {
    return window.localStorage.getItem(deleteMarkName(outboxKey)) !== null;
  } catch {
    return false;
  }
}

/** Deletes everything in the outbox and says what is true afterwards. Never rejects. */
export async function deleteQueued(
  box: Pick<DurableFeedback, "clear" | "storage">,
): Promise<DeleteOutcome> {
  try {
    await box.clear();
    return "deleted";
  } catch {
    // A read is ordered after any delete still under way, so its answer is final.
    try {
      return (await box.storage.all()).length === 0 ? "deleted" : "kept";
    } catch {
      return "unknown";
    }
  }
}
