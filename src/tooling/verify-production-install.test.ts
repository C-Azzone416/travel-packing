// Checker tests ONLY: synthetic manifests and a stub `git`. They prove what the proof step accepts and refuses; they say nothing about
// the real SDK bytes (npm ci verifies those against the lock integrity in the owner's workflow run).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Reject, SDK, verify } from "../../scripts/verify-production-install.mjs";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Options {
  pin?: string;
  locked?: Partial<{ version: string; resolved: string; integrity: string }> | null;
  installed?: { name: string; version: string } | null;
}
function project({
  pin = "1.2.3",
  locked = {},
  installed = { name: SDK, version: pin },
}: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "verify-install-"));
  made.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { [SDK]: pin } }));
  const entry =
    locked === null
      ? undefined
      : {
          version: pin,
          resolved: "https://npm.pkg.github.com/download/@masra91/framebriar/1.2.3/x",
          integrity: `sha512-${"A".repeat(86)}==`,
          ...locked,
        };
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ packages: entry ? { [`node_modules/${SDK}`]: entry } : {} }),
  );
  if (installed) {
    mkdirSync(join(dir, "node_modules", SDK), { recursive: true });
    writeFileSync(join(dir, "node_modules", SDK, "package.json"), JSON.stringify(installed));
  }
  return dir;
}
const cleanGit = () => 0;
const message = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Reject);
    return (error as Error).message;
  }
  return "";
};

describe("verify (the Production install proof)", () => {
  it("accepts the pinned private SDK, clean manifests and an environment without credentials", () => {
    expect(verify({ cwd: project(), env: { PATH: "/bin" }, run: cleanGit })).toBe(0);
  });

  it.each(["NODE_AUTH_TOKEN", "NPM_AUTH_TOKEN", "NPM_TOKEN", "FRAMEBRIAR_PACKAGES_TOKEN"])(
    "refuses when %s is still in the environment, naming the variable only",
    (name) => {
      const text = message(() =>
        verify({ cwd: project(), env: { [name]: "canary-token-value" }, run: cleanGit }),
      );
      expect(text).toContain(name);
      expect(text).not.toContain("canary-token-value");
    },
  );

  it("refuses when the install changed a manifest or .npmrc (git diff is not clean)", () => {
    expect(message(() => verify({ cwd: project(), env: {}, run: () => 1 }))).toMatch(
      /differ from git/,
    );
  });

  it.each([
    ["an unpinned range", { pin: "^1.2.3" }, /exact version/],
    ["no lock entry", { locked: null }, /lock entry/],
    ["a lock entry at another version", { locked: { version: "9.9.9" } }, /lock entry/],
    [
      "a lock entry from the public registry",
      { locked: { resolved: "https://registry.npmjs.org/x" } },
      /lock entry/,
    ],
    ["a lock entry without an integrity hash", { locked: { integrity: "" } }, /lock entry/],
    ["no installed SDK", { installed: null }, /not installed/],
    [
      "another installed version",
      { installed: { name: SDK, version: "1.2.4" } },
      /pinned name and version/,
    ],
    [
      "another installed name",
      { installed: { name: "evil", version: "1.2.3" } },
      /pinned name and version/,
    ],
  ] as [string, Options, RegExp][])("refuses %s", (_name, options, expected) => {
    expect(message(() => verify({ cwd: project(options), env: {}, run: cleanGit }))).toMatch(
      expected,
    );
  });
});
