// No deployed build (Preview or Production) carries Framebriar. Fail if its UI, server routes or any browser-SDK chunk enters one.
// Run after both production bundlers and on the offline Preview output; only local development and e2e builds contain this code.

import { statSync } from "node:fs";
import {
  FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS,
  FRAMEBRIAR_MARKERS,
  markerHits,
} from "../src/tooling/build-markers";

// Usage: tsx scripts/check-no-feedback-in-build.ts [dir...]   (default .next)
// Pass `.vercel/output .next` to check what a deploy uploads: the output holds the browser files, while its server functions point at
// the compiled server files in `.next`, which is where server-side Framebriar code would be.
const DIRS = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [".next"];

for (const dir of DIRS) {
  try {
    statSync(dir);
  } catch {
    console.error(`No ${dir} directory: build first.`);
    process.exit(2);
  }
}

const MARKERS = [...FRAMEBRIAR_MARKERS, ...FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS];
const hits = DIRS.flatMap((dir) => markerHits(dir, MARKERS));
if (hits.length > 0) {
  for (const name of new Set(hits.map((hit) => hit.name))) {
    const files = hits.filter((hit) => hit.name === name);
    console.error(`${name} is present in this deployable build (${files.length} files):`);
    for (const file of files.slice(0, 10)) console.error(`  ${file.path}`);
  }
  process.exit(1);
}
console.log("ok: no Framebriar UI or browser SDK is in this deployable build");
