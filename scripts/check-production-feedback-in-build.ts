// The positive counterpart of check-no-feedback-in-build for the ONE deployable build that carries feedback: Production built with
// FEEDBACK_PRODUCTION_BUILD=1 (npm run build:production-feedback). Fails unless every Framebriar app/SDK marker is present and no
// browser credential code is. Screenshot capture and e2e-only code stay forbidden by their own checks, which CI runs on the same build.

import { statSync } from "node:fs";
import { flaggedProductionProblems } from "../src/tooling/feedback-build-check";

// Usage: tsx scripts/check-production-feedback-in-build.ts [dir...]   (default .next)
// Pass `.vercel/output .next` to check what a deploy uploads: browser files in the output, server code in `.next`.
const DIRS = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [".next"];

for (const dir of DIRS) {
  try {
    statSync(dir);
  } catch {
    console.error(`No ${dir} directory: build with npm run build:production-feedback first.`);
    process.exit(2);
  }
}

const problems = flaggedProductionProblems(DIRS);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(
  "ok: Framebriar UI, server routes and each used browser SDK chunk are in this flagged Production build, and no browser credential code is",
);
