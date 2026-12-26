// scripts/require-ci.ts run for real, with a stand-in `gh` on the PATH: the production deploy's call (no flag) must accept only a
// push run on main (#455), while `npm run ci:gate` (--any-event) still reads pull request runs.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CiRun } from "./ci-gate";

const SHA = "a".repeat(40);
let bin: string;

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "require-ci-"));
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\nif [ "$1" = pr ]; then echo "$STUB_HEAD"; else echo "$STUB_RUNS"; fi\n',
  );
  chmodSync(join(bin, "gh"), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const run = (changes: Partial<CiRun>): CiRun => ({
  status: "completed",
  conclusion: "success",
  headSha: SHA,
  createdAt: "2026-10-19T10:00:00Z",
  databaseId: 1,
  event: "push",
  headBranch: "main",
  ...changes,
});
const laterPr = run({
  event: "pull_request",
  headBranch: "back-merge/v1",
  createdAt: "2026-10-19T11:00:00Z",
  databaseId: 2,
});

function requireCi(args: string[], runs: CiRun[]) {
  return spawnSync(join("node_modules", ".bin", "tsx"), ["scripts/require-ci.ts", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_RUNS: JSON.stringify(runs),
      STUB_HEAD: SHA,
    },
  }).status;
}

describe("scripts/require-ci.ts", () => {
  it("the production call refuses a green pull request run on its own", () => {
    expect(requireCi([SHA], [laterPr])).toBe(1);
  });

  it("the production call passes on a green main push run, with a newer pull request run present", () => {
    expect(requireCi([SHA], [run({}), laterPr])).toBe(0);
  });

  it("ci:gate still reads pull request runs, by number or SHA", () => {
    expect(requireCi(["--any-event", SHA], [laterPr])).toBe(0);
    expect(requireCi(["--any-event", "655"], [laterPr])).toBe(0);
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
    expect(scripts["ci:gate"]).toBe("tsx scripts/require-ci.ts --any-event");
  });

  it("refuses an unknown flag, a second commit and no commit", () => {
    for (const args of [["--anything", SHA], [SHA, SHA], [], ["--any-event"]])
      expect(requireCi(args, [run({})]), args.join(" ")).toBe(2);
  });
});
