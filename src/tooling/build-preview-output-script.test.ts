// scripts/build-preview-output.ts, run for real in a temporary folder with a stand-in CLI and a stand-in harden.mjs: the locked
// Vercel CLI must never start before harden.mjs has succeeded.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCKED_VERCEL } from "./preview-output";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "build-preview-output-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Runs the script; returns its exit status and which stand-ins ran, in order. */
function run(hardenStatus: number, buildStatus = 0) {
  const log = join(root, "calls.log");
  const record = (name: string, status: number) =>
    `require("node:fs").appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${name}\n`)});\nprocess.exit(${status});\n`;
  const cli = join(root, LOCKED_VERCEL);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, `#!/usr/bin/env node\n${record("vercel", buildStatus)}`, { mode: 0o755 });
  writeFileSync(
    join(root, "tools/vercel-cli/harden.mjs"),
    `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${record("harden", hardenStatus)}`,
  );
  const { status } = spawnSync(
    resolve("node_modules/.bin/tsx"),
    [resolve("scripts/build-preview-output.ts")],
    { cwd: root, encoding: "utf8" },
  );
  return { status, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

describe("scripts/build-preview-output.ts", () => {
  it("hardens the locked CLI, then builds with it", () => {
    expect(run(0)).toEqual({ status: 0, calls: ["harden", "vercel"] });
  });

  it("never starts the CLI when hardening fails", () => {
    expect(run(3)).toEqual({ status: 3, calls: ["harden"] });
  });

  it("fails when the build fails", () => {
    expect(run(0, 4)).toEqual({ status: 4, calls: ["harden", "vercel"] });
  });
});

describe("the inactive reviewed-CI template", () => {
  it("hardens the locked CLI straight after each install, itself or through build:preview-output", () => {
    const lines = readFileSync("tools/reviewed-ci/reviewed-package-ci.yml", "utf8")
      .split("\n")
      .map((l) => l.trim());
    const next = lines.flatMap((l, i) =>
      l.startsWith("npm ci --prefix tools/vercel-cli") ? [lines[i + 1]] : [],
    );
    expect(next).toEqual(["node tools/vercel-cli/harden.mjs", "npm run build:preview-output"]);
  });
});
