// Runs right after the Production-only `npm ci --ignore-scripts` (the one step that holds the package credential) and BEFORE any
// dependency lifecycle script, build or Vercel step. It proves, with no credential in its own environment:
//   1. no package credential variable is present here (the install step's env is scoped to that step alone);
//   2. package.json, package-lock.json and .npmrc are exactly what git has (the install changed nothing);
//   3. the SDK is installed at exactly the version package.json pins, and the lock entry is the private GitHub package with an integrity hash.
// npm ci itself verifies every installed byte against the lockfile integrity, so a credential cannot change what was installed.
// Dependency-free (Node built-ins). Never reads, prints or forwards a token.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SDK = "@masra91/framebriar";
const FILES = ["package.json", "package-lock.json", ".npmrc"];
const CREDENTIALS = ["NODE_AUTH_TOKEN", "NPM_AUTH_TOKEN", "NPM_TOKEN", "FRAMEBRIAR_PACKAGES_TOKEN"];
export class Reject extends Error {}
const need = (ok, why) => {
  if (!ok) throw new Reject(why);
};
const jsonOf = (path, what) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Reject(`${what} is missing or not valid JSON`);
  }
};
const spawn = (file, args, options) =>
  spawnSync(file, args, { stdio: "inherit", ...options }).status ?? 1;

/** Returns 0 only when every proof holds; throws Reject (naming the proof, never a value) otherwise. `run` is injected by tests. */
export function verify({ cwd = process.cwd(), env = process.env, run = spawn } = {}) {
  for (const name of CREDENTIALS) {
    need(
      !env[name],
      `${name} is present after the install step; it must be scoped to that step only`,
    );
  }
  need(
    run("git", ["diff", "--exit-code", "--", ...FILES], { cwd, env }) === 0,
    "package.json, package-lock.json or .npmrc differ from git after the install",
  );
  const pkg = jsonOf(join(cwd, "package.json"), "package.json");
  const pin = pkg.dependencies?.[SDK];
  need(
    typeof pin === "string" && /^\d+\.\d+\.\d+$/.test(pin),
    "package.json must pin the SDK to one exact version",
  );
  const lock = jsonOf(join(cwd, "package-lock.json"), "package-lock.json");
  const entry = lock.packages?.[`node_modules/${SDK}`];
  need(
    entry?.version === pin &&
      typeof entry.resolved === "string" &&
      entry.resolved.startsWith("https://npm.pkg.github.com/") &&
      /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? ""),
    "the lock entry for the SDK is not the pinned private package with an integrity hash",
  );
  const installed = join(cwd, "node_modules", SDK, "package.json");
  need(existsSync(installed), "the SDK is not installed");
  const manifest = jsonOf(installed, "the installed SDK manifest");
  need(
    manifest.name === SDK && manifest.version === pin,
    "the installed SDK is not the pinned name and version",
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = verify();
    console.log(
      "production install: ok (manifests unchanged, pinned SDK present, no credential left in the environment)",
    );
  } catch (error) {
    console.error(
      `::error::production install: ${error instanceof Reject ? error.message : "unexpected failure"}`,
    );
    process.exitCode = 1;
  }
}
