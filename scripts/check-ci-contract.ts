// No install: scan must validate the aggregate and job contracts even if unit/checks are omitted or masked.
// Like the other drift checks, this cannot prevent an edit to both the workflow and its checker.
import { readFileSync } from "node:fs";
import { checkCiWorkflow } from "../src/tooling/workflow-check.ts";

const problems = checkCiWorkflow(readFileSync(".github/workflows/ci.yml", "utf8"));
for (const problem of problems) console.error(`ci.yml: ${problem}`);
if (!problems.length) console.log("ci.yml: contract ok (no install)");
process.exit(problems.length ? 1 : 0);
