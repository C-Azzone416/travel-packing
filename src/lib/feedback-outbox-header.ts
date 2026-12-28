/**
 * The request header that says which account's outbox a queued report came from: the opaque `outboxKey` the server itself issued for
 * that account and its generation. The browser sends the key the report was QUEUED under, never the one it believes is current, and
 * the server refuses the report unless it is the signed-in account's own. It is not a credential: the session still decides who is
 * asking.
 */
export const FEEDBACK_OUTBOX_HEADER = "x-feedback-outbox";
