// Run only from the trusted checkout after preflight and environment approval.
// The npm process receives only the trusted manifests and a throw-away configuration.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInputs, digest } from "./policy.mjs";

export function install(env, run = spawnSync) {
  checkInputs(env);
  if (!env.REVIEWED_PACKAGE_READ || !env.RUNNER_TEMP || !env.GITHUB_WORKSPACE)
    throw new Error("Missing restricted install inputs");
  const read = (path) => {
    const full = join(env.GITHUB_WORKSPACE, path);
    if (!lstatSync(full).isFile()) throw new Error("Regular manifests required");
    return readFileSync(full);
  };
  if (digest(read) !== env.REVIEW_MANIFESTS) throw new Error("Unexpected trusted inputs");
  const dir = mkdtempSync(join(env.RUNNER_TEMP, "reviewed-"));
  try {
    for (const path of ["package.json", "package-lock.json"])
      writeFileSync(join(dir, path), read(path), { mode: 0o600 });
    const config = join(dir, "isolated.npmrc");
    writeFileSync(
      config,
      [
        "registry=https://registry.npmjs.org/",
        "@masra91:registry=https://npm.pkg.github.com/",
        "//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}",
        "ignore-scripts=true",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const result = run(
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-progress"],
      {
        cwd: dir,
        stdio: "ignore",
        timeout: 300000,
        env: {
          PATH: env.PATH,
          HOME: dir,
          TMPDIR: dir,
          npm_config_userconfig: config,
          npm_config_globalconfig: "/dev/null",
          npm_config_cache: join(dir, "cache"),
          npm_config_logs_max: "0",
          NODE_AUTH_TOKEN: env.REVIEWED_PACKAGE_READ,
        },
      },
    );
    if (result.status !== 0 || result.error) throw new Error("Private install failed");
    renameSync(join(dir, "node_modules"), join(env.GITHUB_WORKSPACE, "node_modules"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    install(process.env);
  } catch {
    console.error("Restricted install stopped. No npm output is published.");
    process.exitCode = 1;
  }
}
