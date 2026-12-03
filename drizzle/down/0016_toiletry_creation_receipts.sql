-- Lossy: every creation receipt is discarded, so a Retry of an earlier request is no longer recognised (#553).
DROP TABLE "toiletry_creation_receipts";
