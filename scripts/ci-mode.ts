// First real step of the `ci` job: decides how much of CI this run does (src/tooling/ci-mode.ts) and writes `mode=` to
// GITHUB_OUTPUT. Reads EVENT_NAME, PR_NUMBER, GITHUB_REPOSITORY and GH_TOKEN from the environment.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { decideMode, resolveDraft } from "../src/tooling/ci-mode";

const repo = process.env.GITHUB_REPOSITORY ?? "";
const run = (file: string, args: string[]) => execFileSync(file, args, { encoding: "utf8" }).trim();

// The event payload's draft flag can be stale; ask GitHub now. A lookup failure means "not a draft" (full validation).
function liveDraft(): boolean {
  try {
    return resolveDraft(
      run("gh", ["api", `repos/${repo}/pulls/${process.env.PR_NUMBER}`, "--jq", ".draft"]),
    );
  } catch {
    return false;
  }
}

const event = process.env.EVENT_NAME ?? "";
const decision = decideMode({ event, draft: event === "pull_request" && liveDraft() });
console.log(`ci mode: ${decision.mode} (${decision.reason})`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${decision.mode}\n`);
