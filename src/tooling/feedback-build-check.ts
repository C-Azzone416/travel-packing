// What a build must or must not contain for Framebriar, by marker text (src/tooling/build-markers.ts). The deployable Production build
// that the deploy flags (FEEDBACK_PRODUCTION_BUILD=1) must contain every feedback marker and no browser credential path; every other
// deployable build (unflagged Production, Preview) must contain none (scripts/check-no-feedback-in-build.ts keeps that side). Capture
// and e2e-only code are separate checks (check:no-capture-in-build, check:no-e2e-in-build) that stay mandatory on a flagged build.
// This only reads text files under the given directories; it never runs, loads or downloads anything.

import {
  FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS,
  FRAMEBRIAR_MARKERS,
  markerHits,
} from "./build-markers";

/** Everything wrong with a flagged Production build's directories (empty when it carries the feedback feature and nothing forbidden). */
export function flaggedProductionProblems(dirs: readonly string[]): string[] {
  const problems: string[] = [];
  const found = new Set(
    dirs.flatMap((dir) => markerHits(dir, FRAMEBRIAR_MARKERS)).map((h) => h.name),
  );
  for (const marker of FRAMEBRIAR_MARKERS) {
    if (!found.has(marker.name))
      problems.push(`${marker.name} is missing from the flagged Production build`);
  }
  const credentialHits = dirs.flatMap((dir) =>
    markerHits(dir, FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS),
  );
  for (const name of new Set(credentialHits.map((hit) => hit.name))) {
    const files = credentialHits.filter((hit) => hit.name === name);
    problems.push(
      `${name} is in the flagged Production build (${files.length} files); the browser must hold no credential: ${files
        .slice(0, 3)
        .map((file) => file.path)
        .join(", ")}`,
    );
  }
  return problems;
}
