// "Is CI green for exactly this commit?" Usage: tsx scripts/require-ci.ts [--any-event] <full-sha | pull-request-number>
// Exits 0 only when the latest CI run on that exact commit is complete and successful (src/tooling/ci-gate.ts). Without the flag,
// as the manual production deploy calls it (once, no waiting), only push runs on main count (#455). `--any-event` is for anyone
// about to merge, whose evidence is the pull request's own run: `npm run ci:gate -- <pr number>`.
import { execFileSync } from "node:child_process";
import { ciVerdict, productionCiVerdict, type CiRun } from "../src/tooling/ci-gate";

const args = process.argv.slice(2).map((value) => value.trim());
const anyEvent = args[0] === "--any-event";
const [arg = "", ...rest] = anyEvent ? args.slice(1) : args;
if (!arg || arg.startsWith("-") || rest.length > 0) {
  console.error("usage: require-ci [--any-event] <full-sha | pull-request-number>");
  process.exit(2);
}
const gh = (command: string[]) => execFileSync("gh", command, { encoding: "utf8" }).trim();
const sha = /^\d+$/.test(arg)
  ? gh(["pr", "view", arg, "--json", "headRefOid", "--jq", ".headRefOid"])
  : arg;
const runs = JSON.parse(
  gh([
    "run",
    "list",
    "--workflow",
    "ci.yml",
    "--commit",
    sha,
    // asked of GitHub too, so other runs cannot push the push run off the first page
    ...(anyEvent ? [] : ["--event", "push", "--branch", "main"]),
    "--json",
    "status,conclusion,headSha,createdAt,databaseId,event,headBranch",
  ]),
) as CiRun[];
const verdict = anyEvent ? ciVerdict(runs, sha) : productionCiVerdict(runs, sha);
const scope = anyEvent ? "" : " (push runs on main only)";
console.log(
  verdict.ok
    ? `ci for ${sha}: success${scope}`
    : `ci for ${sha}: NOT green${scope}: ${verdict.reason}`,
);
process.exit(verdict.ok ? 0 : 1);
