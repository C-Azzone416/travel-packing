// Usage: tsx scripts/smoke-production-feedback.ts https://packed-smart.vercel.app
// Production only, after "Prove the Production alias belongs to this deployment". One anonymous read-only GET; see
// src/tooling/production-feedback-smoke.ts. Needs no secret. Exit 1 on anything but the app's own 401 UNAUTHENTICATED JSON.
import { appendFileSync } from "node:fs";
import { smokeProductionFeedback } from "../src/tooling/production-feedback-smoke";

smokeProductionFeedback(process.argv[2] ?? "", fetch).then((result) => {
  console.log(result.message);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.message}\n`);
  process.exit(result.ok ? 0 : 1);
});
