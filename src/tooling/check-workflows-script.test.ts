// scripts/check-workflows.ts (what `npm run check:workflows` runs) on a copy of the real files: the workflow directory itself is
// checked (#455), so a new file cannot slip past the rules that only read ci.yml and deploy-vercel.yml.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** A workflow that passed every check before #455's directory rule: it takes a secret and write access on a pull request. */
const ROGUE = `name: rogue
on: pull_request
permissions:
  contents: write
jobs:
  take:
    runs-on: ubuntu-24.04
    environment: production
    steps:
      - run: echo "\${{ secrets.VERCEL_TOKEN }}"
`;

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "check-workflows-"));
  for (const path of [
    ".github",
    "tools/vercel-cli/package.json",
    "tools/vercel-cli/package-lock.json",
  ])
    cpSync(path, join(root, path), { recursive: true });
  for (const path of ["vercel.json", "playwright.config.ts"]) cpSync(path, join(root, path));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const check = (native = false) =>
  spawnSync(
    native ? process.execPath : resolve("node_modules/.bin/tsx"),
    native
      ? ["--experimental-strip-types", resolve("scripts/check-ci-contract.ts")]
      : [resolve("scripts/check-workflows.ts")],
    {
      cwd: root,
      encoding: "utf8",
    },
  );

describe("scripts/check-workflows.ts", () => {
  it("passes on the real files", () => {
    expect(check().status).toBe(0);
    expect(check(true).status).toBe(0);
  });

  // Exercise the real always-run entry point and its exit status, independently of unit's aggregate dependency.
  it.each([
    [
      "summary drops unit while unit fails",
      (s: string) =>
        s
          .replace("for job in unit build e2e-build e2e;", "for job in build e2e-build e2e;")
          .replace("npm run test:coverage", "false"),
    ],
    [
      "checks masked and unit omitted from aggregate",
      (s: string) =>
        s
          .replace("run: npm run check:workflows", "run: npm run check:workflows || true")
          .replace("for job in unit build e2e-build e2e;", "for job in build e2e-build e2e;")
          .replace("needs: [mode, scan, checks, unit,", "needs: [mode, scan, checks,"),
    ],
    [
      "summary exits early",
      (s: string) => s.replace("          result()", "          exit 0\n          result()"),
    ],
    [
      "coverage failure masked",
      (s: string) => s.replace("tee coverage-summary.txt", "tee coverage-summary.txt || true"),
    ],
    [
      "workflow check failure masked",
      (s: string) =>
        s.replace("run: npm run check:workflows", "run: npm run check:workflows || true"),
    ],
    [
      "unit depends on skipped bridge",
      (s: string) => s.replace("    needs: mode", "    needs: [mode, bridge]"),
    ],
    [
      "heavy checkout ref override",
      (s: string) =>
        s.replace(/(  unit:[\s\S]*?        with:)/, "$1\n          ref: refs/heads/develop"),
    ],
    [
      "browser budget shortened",
      (s: string) => s.replace("    timeout-minutes: 45", "    timeout-minutes: 30"),
    ],
    [
      "test budget shortened",
      (s: string) => s.replace("        timeout-minutes: 30", "        timeout-minutes: 20"),
    ],
    ...[
      "npx vc --prod",
      "tools/*/node_modules/.bin/v? --prod",
      '"$CLI" --prod',
      "npx vc --prod || true",
    ].map(
      (command) =>
        [
          command,
          (s: string) =>
            s.replace(
              "    steps:\n",
              `    steps:\n      - name: added command\n        run: ${command}\n`,
            ),
        ] as const,
    ),
  ] as const)("rejects %s", (_name, mutate) => {
    const path = join(root, ".github/workflows/ci.yml");
    const original = readFileSync(path, "utf8");
    const changed = mutate(original);
    expect(changed).not.toBe(original);
    writeFileSync(path, changed);
    try {
      const result = check(true);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /run commands must be exactly|must need exactly|checkout must use|e2e budget/,
      );
    } finally {
      writeFileSync(path, original);
    }
  });

  it.each(["rogue.yml", "rogue.yaml", "ci.yaml", "Ci.yml.bak", "notes.txt", "sub/rogue.yml"])(
    "fails when .github/workflows holds %s",
    (name) => {
      const added = join(root, ".github", "workflows", name);
      mkdirSync(join(added, ".."), { recursive: true });
      writeFileSync(added, ROGUE);
      try {
        const result = check();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`.github/workflows/${name.split("/")[0]}: not an allowed`);
      } finally {
        rmSync(join(root, ".github", "workflows", name.split("/")[0]), { recursive: true });
      }
    },
  );
});
