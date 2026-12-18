// #455 stage 3a. Production's anonymous install: the deploy job holds no package credential, and Production never needs the private
// SDK (next.config.ts stubs every feedback module). This installs from the public registry only:
//   1. derive manifests without the ONE private dependency, rejecting anything else non-public or without an integrity hash;
//   2. hide .npmrc (its scope route and token placeholder), run `npm ci --ignore-scripts` with no credential in the environment;
//   3. ALWAYS restore the exact original bytes (npm may fail), then prove `git diff` is clean and the SDK was never installed.
// Dependency-free (Node built-ins). Never reads, prints or forwards a token.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SDK = "@masra91/framebriar";
const PUBLIC = "https://registry.npmjs.org/";
const FILES = ["package.json", "package-lock.json", ".npmrc"];
export class Reject extends Error {}
const need = (ok, why) => {
  if (!ok) throw new Reject(why);
};
const jsonOf = (text, what) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Reject(`${what} is not valid JSON`);
  }
};

/** Manifest texts without exactly the SDK (root dependency line and its lock entry). Throws Reject on anything unexpected. */
export function derive(packageText, lockText) {
  const pkg = jsonOf(packageText, "package.json");
  const lock = jsonOf(lockText, "package-lock.json");
  need(
    lock.lockfileVersion === 3 && lock.packages && typeof lock.packages === "object",
    "an npm lockfile v3 is required",
  );
  for (const field of ["devDependencies", "optionalDependencies", "peerDependencies", "overrides"])
    need(
      !JSON.stringify(pkg[field] ?? {}).includes("@masra91"),
      `package.json ${field} names @masra91`,
    );
  need(pkg.dependencies?.[SDK] !== undefined, "package.json does not depend on the SDK");
  const root = lock.packages[""];
  need(
    root?.dependencies?.[SDK] === pkg.dependencies[SDK],
    "the lock root and package.json disagree about the SDK",
  );
  const entry = `node_modules/${SDK}`;
  need(
    lock.packages[entry]?.resolved?.startsWith("https://npm.pkg.github.com/"),
    "the SDK lock entry is missing or not the private package",
  );
  need(
    !lock.packages[entry].dependencies &&
      !lock.packages[entry].optionalDependencies &&
      !lock.packages[entry].peerDependencies,
    "the SDK has dependencies; nothing but the SDK may be removed",
  );
  delete pkg.dependencies[SDK];
  delete root.dependencies[SDK];
  delete lock.packages[entry];
  for (const [path, item] of Object.entries(lock.packages)) {
    if (path === "") continue;
    need(!path.includes("@masra91"), `lock entry ${path} is another private package`);
    need(
      typeof item.resolved === "string" && item.resolved.startsWith(PUBLIC),
      `lock entry ${path} is not from ${PUBLIC}`,
    );
    need(
      /^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(item.integrity ?? ""),
      `lock entry ${path} has no integrity hash`,
    );
    need(
      !JSON.stringify([
        item.dependencies,
        item.optionalDependencies,
        item.peerDependencies,
      ]).includes("@masra91"),
      `lock entry ${path} depends on @masra91`,
    );
  }
  return {
    packageText: `${JSON.stringify(pkg, null, 2)}\n`,
    lockText: `${JSON.stringify(lock, null, 2)}\n`,
  };
}

// Only what npm needs to run. Everything else (tokens, DATABASE_URL*, OWNER_EMAIL_ALLOWLIST, SEED_*, GitHub and Vercel variables...) is
// left behind, so no secret can reach npm or a package's tooling, and no inherited npm config can add a registry.
const ALLOWED =
  /^(?:PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z]+|TERM|TZ|TMPDIR|CI|GITHUB_ACTIONS)$/;

/** The environment npm gets: an allowlist, the public registry only, and a fresh private cache, userconfig and globalconfig. */
export function anonymousEnv(env, scratch) {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key, value]) => ALLOWED.test(key) && typeof value === "string"),
  );
  return {
    ...clean,
    NPM_CONFIG_REGISTRY: PUBLIC,
    NPM_CONFIG_CACHE: join(scratch, "cache"),
    NPM_CONFIG_USERCONFIG: join(scratch, "user.npmrc"),
    NPM_CONFIG_GLOBALCONFIG: join(scratch, "global.npmrc"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
  };
}

const spawn = (file, args, options) =>
  spawnSync(file, args, { stdio: "inherit", ...options }).status ?? 1;

/** The whole install. `run(file, args, options)` returns an exit status (injected by tests). Returns 0 only when every proof holds. */
export function install({ cwd = process.cwd(), env = process.env, run = spawn } = {}) {
  const path = (name) => join(cwd, name);
  const original = Object.fromEntries(
    FILES.map((name) => [name, existsSync(path(name)) ? readFileSync(path(name)) : null]),
  );
  need(
    original["package.json"] && original["package-lock.json"],
    "package.json and package-lock.json are required",
  );
  const next = derive(
    original["package.json"].toString("utf8"),
    original["package-lock.json"].toString("utf8"),
  );
  const scratch = mkdtempSync(join(tmpdir(), "public-install-"));
  let status = 1;
  try {
    writeFileSync(path("package.json"), next.packageText);
    writeFileSync(path("package-lock.json"), next.lockText);
    rmSync(path(".npmrc"), { force: true });
    status = run("npm", ["ci", "--ignore-scripts"], { cwd, env: anonymousEnv(env, scratch) });
  } finally {
    for (const name of FILES) {
      if (original[name] === null) rmSync(path(name), { force: true });
      else writeFileSync(path(name), original[name]);
    }
    rmSync(scratch, { recursive: true, force: true });
  }
  need(
    run("git", ["diff", "--exit-code", "--", ...FILES], { cwd, env }) === 0,
    "the source manifests differ from git after the install",
  );
  need(!existsSync(join(cwd, "node_modules", SDK)), "the private SDK is present in node_modules");
  need(status === 0, `npm ci failed (exit ${status})`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = install();
    console.log("public install: ok (SDK-free; source manifests restored and clean)");
  } catch (error) {
    console.error(
      `::error::public install: ${error instanceof Reject ? error.message : `unexpected failure: ${error}`}`,
    );
    process.exitCode = 1;
  }
}
