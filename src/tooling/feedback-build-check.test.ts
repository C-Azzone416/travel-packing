// Checker tests ONLY: synthetic directories that hold marker TEXT. They prove the checker's decisions; they are not a build and say
// nothing about the real SDK or a compiled artifact (that proof needs the SDK and runs in the reviewed CI).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS, FRAMEBRIAR_MARKERS } from "./build-markers";
import { flaggedProductionProblems } from "./feedback-build-check";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dirWith(texts: string[], nested = false): string {
  const dir = mkdtempSync(join(tmpdir(), "flagged-check-"));
  made.push(dir);
  const target = nested ? join(dir, "static", "chunks") : dir;
  mkdirSync(target, { recursive: true });
  texts.forEach((text, index) => writeFileSync(join(target, `f${index}.js`), `x("${text}");`));
  return dir;
}
const ALL = FRAMEBRIAR_MARKERS.map((marker) => marker.text);

describe("flaggedProductionProblems", () => {
  it("passes a build that holds every feedback marker and no browser credential code", () => {
    expect(flaggedProductionProblems([dirWith(ALL, true)])).toEqual([]);
  });

  it("accepts markers spread across the output and .next directories", () => {
    const half = Math.ceil(ALL.length / 2);
    expect(
      flaggedProductionProblems([dirWith(ALL.slice(0, half)), dirWith(ALL.slice(half))]),
    ).toEqual([]);
  });

  it.each(FRAMEBRIAR_MARKERS.map((marker) => [marker.name, marker.text] as const))(
    "fails when %s is missing, naming it",
    (name, text) => {
      const problems = flaggedProductionProblems([dirWith(ALL.filter((one) => one !== text))]);
      expect(problems).toEqual([`${name} is missing from the flagged Production build`]);
    },
  );

  it("fails an empty build (an inert or dark build must not pass the positive check)", () => {
    expect(flaggedProductionProblems([dirWith([])])).toHaveLength(FRAMEBRIAR_MARKERS.length);
  });

  it.each(
    FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS.map((marker) => [marker.name, marker.text] as const),
  )("fails when browser credential code (%s) is present", (name, text) => {
    const problems = flaggedProductionProblems([dirWith([...ALL, text])]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${name} is in the flagged Production build`);
  });

  it("does not treat Next's incremental cache as part of the build", () => {
    const dir = dirWith(ALL.filter((text) => text !== ALL[0]));
    mkdirSync(join(dir, "cache"));
    writeFileSync(join(dir, "cache", "old.js"), ALL[0]);
    expect(flaggedProductionProblems([dir])).toHaveLength(1);
  });
});
