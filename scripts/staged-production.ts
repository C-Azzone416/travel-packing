// Usage: tsx scripts/staged-production.ts <record|verify>
// Production only; read-only towards Vercel (see src/tooling/staged-production.ts). Inputs come from the environment:
// VERCEL_TOKEN, VERCEL_ORG_ID, PRODUCTION_ALIAS; verify: LIVE_BEFORE_ID, LIVE_BEFORE_SHA, JOB_STATUS, DEPLOY_URL,
// GITHUB_SHA, RELEASE_TREE. Exits 1 on anything it cannot prove; never prints the token.
import { appendFileSync } from "node:fs";
import { runStaged } from "../src/tooling/staged-production";

function summary(line: string): void {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

async function main(): Promise<void> {
  const { outputs, lines } = await runStaged(process.argv[2], process.env);
  if (outputs.length) {
    if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is not set");
    appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
  }
  for (const line of lines) summary(line);
}

main().catch((error: unknown) => {
  summary(
    `Staged release: FAILED. ${error instanceof Error ? error.message : "it could not be verified"}. Do not promote.`,
  );
  process.exit(1);
});
