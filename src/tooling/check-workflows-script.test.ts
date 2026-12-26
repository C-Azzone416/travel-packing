// scripts/check-workflows.ts (what `npm run check:workflows` runs) on a copy of the real files: the workflow directory itself is
// checked (#455), so a new file cannot slip past the rules that only read ci.yml and deploy-vercel.yml.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const check = () =>
  spawnSync(resolve("node_modules/.bin/tsx"), [resolve("scripts/check-workflows.ts")], {
    cwd: root,
    encoding: "utf8",
  });

describe("scripts/check-workflows.ts", () => {
  it("passes on the real files", () => {
    expect(check().status).toBe(0);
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
