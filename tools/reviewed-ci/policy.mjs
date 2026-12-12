// Trusted branch only. No dependency install, external packages or candidate checkout needed.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = "C-Azzone416/travel-packing";
export const workflow = ".github/workflows/reviewed-package-ci.yml";
export const files = [
  ".npmrc",
  ".nvmrc",
  "package.json",
  "package-lock.json",
  "tools/vercel-cli/package.json",
  "tools/vercel-cli/package-lock.json",
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sdk = "@masra91/framebriar";
const pin = "59ab788be3c333f4571333f4f94d84e68c75b7bef531a313b991f0053df0d955";
function requireMatch(ok, reason) {
  if (!ok) throw new Error(reason);
}
export function checkInputs(env) {
  requireMatch(
    env.GITHUB_REPOSITORY === repo &&
      env.GITHUB_REPOSITORY_ID === "1423512460" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.GITHUB_ACTOR_ID === "42585558" &&
      env.GITHUB_TRIGGERING_ACTOR === "C-Azzone416" &&
      env.GITHUB_REF === "refs/heads/develop" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_WORKFLOW_REF === repo + "/" + workflow + "@" + env.GITHUB_REF,
    "Unexpected workflow identity, actor, ref or attempt",
  );
  requireMatch(
    /^[1-9][0-9]{0,8}$/.test(env.REVIEW_PR) &&
      /^[a-f0-9]{40}$/.test(env.REVIEW_HEAD) &&
      /^[a-f0-9]{40}$/.test(env.REVIEW_BASE) &&
      /^[a-f0-9]{64}$/.test(env.REVIEW_MANIFESTS) &&
      env.REVIEW_HEAD !== env.REVIEW_BASE &&
      env.REVIEW_BASE === env.GITHUB_SHA &&
      env.REVIEW_WORKFLOW === env.REVIEW_BASE &&
      env.GITHUB_WORKFLOW_SHA === env.REVIEW_WORKFLOW,
    "Missing or mismatched review binding",
  );
}

export function checkLive(env, pr, base) {
  requireMatch(
    pr.number === Number(env.REVIEW_PR) &&
      pr.state === "open" &&
      pr.draft === false &&
      pr.merged === false &&
      pr.head?.repo?.full_name === repo &&
      pr.base?.repo?.full_name === repo &&
      pr.base.ref === "develop" &&
      pr.base.sha === env.REVIEW_BASE &&
      pr.head.sha === env.REVIEW_HEAD &&
      base.ref === "refs/heads/develop" &&
      base.object?.sha === env.REVIEW_BASE,
    "Closed, draft, fork or stale review",
  );
}

export function checkLock(pkg, lock, root) {
  requireMatch(lock.lockfileVersion === 3 && lock.packages?.[""], "Invalid dependency lock");
  const pkgKey = "node_modules/" + sdk;
  if (root) {
    const entry = lock.packages[pkgKey];
    requireMatch(
      pkg.dependencies?.[sdk] === "0.4.1" &&
        lock.packages[""].dependencies?.[sdk] === "0.4.1" &&
        entry?.version === "0.4.1" &&
        sha256(entry.integrity) === pin,
      "Unexpected SDK version or integrity",
    );
  }
  for (const [key, value] of Object.entries(lock.packages)) {
    if (!key) continue;
    requireMatch(
      !value.link &&
        key.startsWith("node_modules/") &&
        !key.includes("..") &&
        /^sha512-[a-zA-Z0-9+/]{86}==$/.test(value.integrity),
      "Invalid lock entry or link",
    );
    const url = new URL(value.resolved);
    const privateEntry = root && key === pkgKey;
    requireMatch(
      url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.port &&
        !url.hash &&
        !url.search &&
        (privateEntry
          ? url.hostname === "npm.pkg.github.com" &&
            /^\/download\/@masra91\/framebriar\/0\.4\.1\/[a-f0-9]+$/.test(url.pathname)
          : url.hostname === "registry.npmjs.org"),
      "Unexpected dependency source",
    );
  }
}

export function digest(read) {
  const inputs = Object.fromEntries(files.map((path) => [path, read(path)]));
  for (const prefix of ["", "tools/vercel-cli/"]) {
    checkLock(
      JSON.parse(inputs[prefix + "package.json"]),
      JSON.parse(inputs[prefix + "package-lock.json"]),
      !prefix,
    );
  }
  return sha256(JSON.stringify(files.map((path) => [path, sha256(inputs[path])])));
}

const git = (args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
export function treeInputs(sha, run = git) {
  const entries = run(["ls-tree", "-rz", sha]).split("\0").filter(Boolean);
  const paths = new Set();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const name = entry.slice(tab + 1);
    requireMatch(
      /^(100644|100755) blob [a-f0-9]{40}$/.test(entry.slice(0, tab)) &&
        !name.split("/").includes("node_modules"),
      "Unexpected link, dependency tree or file type",
    );
    if (files.includes(name)) {
      requireMatch(entry.startsWith("100644 "), "Manifest must be a regular non-executable file");
      paths.add(name);
    }
    requireMatch(
      !/(^|\/)\.npmrc$/i.test(name) || name === ".npmrc",
      "Unexpected npm configuration",
    );
  }
  requireMatch(paths.size === files.length, "Missing manifest");
  return digest((path) => run(["show", sha + ":" + path]));
}
export function checkTrees(env, run = git) {
  const base = treeInputs(env.REVIEW_BASE, run);
  requireMatch(
    base === env.REVIEW_MANIFESTS && treeInputs(env.REVIEW_HEAD, run) === base,
    "Dependency input changes require separate review",
  );
  run(["merge-base", "--is-ancestor", env.REVIEW_BASE, env.REVIEW_HEAD]);
}
export async function api(path, env) {
  const result = await fetch("https://api.github.com/repos/" + repo + "/" + path, {
    headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  requireMatch(result.ok, "GitHub metadata unavailable");
  return result.json();
}
export async function verifyLive(env, read = api) {
  checkInputs(env);
  const [pr, base] = await Promise.all([
    read("pulls/" + env.REVIEW_PR, env),
    read("git/ref/heads/develop", env),
  ]);
  checkLive(env, pr, base);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "digest") {
      console.log(digest((path) => readFileSync(path, "utf8")));
    } else {
      const env = process.env;
      await verifyLive(env);
      if (process.argv[2] === "prepare") {
        requireMatch(
          git(["rev-parse", "HEAD"]).trim() === env.REVIEW_WORKFLOW,
          "Wrong trusted checkout",
        );
        git([
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "https://github.com/" + repo + ".git",
          "refs/pull/" + env.REVIEW_PR + "/head",
        ]);
        requireMatch(git(["rev-parse", "FETCH_HEAD"]).trim() === env.REVIEW_HEAD, "Stale PR ref");
        checkTrees(env);
      } else requireMatch(process.argv[2] === "confirm", "Unknown phase");
    }
  } catch {
    console.error("Reviewed validation refused. Check actors, workflow and exact input bindings.");
    process.exitCode = 1;
  }
}
