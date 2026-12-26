import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anonymousEnv, derive, install, SDK } from "../../scripts/public-install.mjs";

const packageText = readFileSync("package.json", "utf8");
const lockText = readFileSync("package-lock.json", "utf8");
const npmrc = readFileSync(".npmrc", "utf8");
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- loose manifests edited by each mutant

/** The real manifests with one edit, as text. */
function edit(change: (pkg: Json, lock: Json) => void): [string, string] {
  const pkg = JSON.parse(packageText) as Json;
  const lock = JSON.parse(lockText) as Json;
  change(pkg, lock);
  return [JSON.stringify(pkg), JSON.stringify(lock)];
}
const publicEntry = () => ({
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/x/-/x-1.0.0.tgz",
  integrity: `sha512-${"A".repeat(86)}==`,
});

describe("derive", () => {
  it("returns the manifests unchanged: the SDK is vendored source, so no @masra91 package is in them", () => {
    const out = derive(packageText, lockText);
    expect(out).toEqual({ packageText, lockText });
    expect(out.packageText + out.lockText).not.toContain("@masra91");
    expect(Object.keys(JSON.parse(lockText).packages).some((key) => key.includes("@masra91"))).toBe(
      false,
    );
  });

  it.each<[string, (pkg: Json, lock: Json) => void, RegExp]>([
    [
      "a second private package",
      (_p, l) =>
        (l.packages["node_modules/@masra91/other"] = {
          ...publicEntry(),
          resolved: "https://npm.pkg.github.com/download/@masra91/other/1.0.0/x",
        }),
      /another private package|not from/,
    ],
    [
      "a public-path package under @masra91",
      (_p, l) => (l.packages["node_modules/@masra91/other"] = publicEntry()),
      /another private package/,
    ],
    [
      "a non-registry URL",
      (_p, l) => (l.packages["node_modules/zod"].resolved = "https://example.com/zod.tgz"),
      /not from https:\/\/registry\.npmjs\.org/,
    ],
    [
      "a git dependency",
      (_p, l) =>
        (l.packages["node_modules/zod"].resolved = "git+ssh://git@example.com/o/r.git#abc"),
      /not from/,
    ],
    [
      "a registry lookalike",
      (_p, l) =>
        (l.packages["node_modules/zod"].resolved = "https://registry.npmjs.org.evil.test/zod.tgz"),
      /not from/,
    ],
    [
      "a missing resolved URL",
      (_p, l) => delete l.packages["node_modules/zod"].resolved,
      /not from/,
    ],
    [
      "a missing integrity hash",
      (_p, l) => delete l.packages["node_modules/zod"].integrity,
      /no integrity/,
    ],
    [
      "a malformed integrity hash",
      (_p, l) => (l.packages["node_modules/zod"].integrity = "sha1-abc"),
      /no integrity/,
    ],
    [
      "another package depending on @masra91",
      (_p, l) => (l.packages["node_modules/zod"].peerDependencies = { [SDK]: "*" }),
      /depends on @masra91/,
    ],
    [
      "the old private SDK as a dependency",
      (p) => (p.dependencies[SDK] = "0.4.1"),
      /dependencies names @masra91/,
    ],
    [
      "the old private SDK in the lock root",
      (_p, l) => (l.packages[""].dependencies[SDK] = "0.4.1"),
      /lock root names @masra91/,
    ],
    [
      "the SDK also a devDependency",
      (p) => (p.devDependencies[SDK] = "0.4.1"),
      /devDependencies names @masra91/,
    ],
    ["the SDK in overrides", (p) => (p.overrides[SDK] = "0.4.1"), /overrides names @masra91/],
    ["lockfileVersion 2", (_p, l) => (l.lockfileVersion = 2), /lockfile v3/],
  ])("rejects %s", (_name, change, why) => {
    const [pkg, lock] = edit(change);
    expect(() => derive(pkg, lock)).toThrow(why);
  });

  it("rejects text that is not JSON", () => {
    expect(() => derive("{", lockText)).toThrow(/package\.json is not valid JSON/);
    expect(() => derive(packageText, "{")).toThrow(/package-lock\.json is not valid JSON/);
  });
});

describe("anonymousEnv", () => {
  it("keeps only what npm needs, pins the public registry and gives npm a fresh private cache and config", () => {
    const env = anonymousEnv(
      {
        PATH: "/bin",
        HOME: "/h",
        LANG: "C",
        LC_ALL: "C",
        CI: "true",
        GITHUB_ACTIONS: "true",
        NODE_AUTH_TOKEN: "a",
        NPM_TOKEN: "b",
        GH_TOKEN: "c",
        GITHUB_TOKEN: "d",
        REVIEWED_PACKAGE_READ: "e",
        FRAMEBRIAR_PACKAGES_TOKEN: "f",
        VERCEL_TOKEN: "g",
        npm_config__authToken: "h",
        NPM_CONFIG_REGISTRY: "https://evil.test/",
        NPM_CONFIG_USERCONFIG: "/evil",
        NPM_CONFIG_CACHE: "/shared",
        DATABASE_URL: "i",
        DATABASE_URL_UNPOOLED: "j",
        OWNER_EMAIL_ALLOWLIST: "k",
        SEED_DATABASE_URL: "l",
        NEON_AUTH_COOKIE_SECRET: "m",
        NODE_OPTIONS: "--require /evil.js",
        GITHUB_WORKSPACE: "/w",
        ACTIONS_RUNTIME_TOKEN: "n",
      },
      "/scratch",
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/h",
      LANG: "C",
      LC_ALL: "C",
      CI: "true",
      GITHUB_ACTIONS: "true",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
      NPM_CONFIG_CACHE: "/scratch/cache",
      NPM_CONFIG_USERCONFIG: "/scratch/user.npmrc",
      NPM_CONFIG_GLOBALCONFIG: "/scratch/global.npmrc",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    });
  });
});

describe("install (real git repository, fake npm)", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  // A linked worktree's pre-push hook can export an absolute GIT_DIR that overrides cwd.
  const gitEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: "test" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      env: gitEnv,
      stdio: "pipe",
    });
  const gitStatus = (file: string, args: string[], cwd: string) =>
    spawnSync(file, args, { cwd, env: gitEnv, stdio: "pipe" }).status ?? 1;
  function repo(
    files: Record<string, string> = {
      "package.json": packageText,
      "package-lock.json": lockText,
      ".npmrc": npmrc,
    },
  ): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-test-"));
    dirs.push(dir);
    git(dir, "init", "-q");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "x");
    return dir;
  }
  type Run = (
    file: string,
    args: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ) => number;
  /** npm is faked by `npm`; git is real, so the clean-tree proof is real. */
  const runWith =
    (npm: Run): Run =>
    (file, args, options) =>
      file === "npm" ? npm(file, args, options) : gitStatus(file, args, options.cwd);
  const sameBytes = (dir: string) =>
    ["package.json", "package-lock.json", ".npmrc"].every(
      (n) =>
        readFileSync(join(dir, n), "utf8") ===
        { "package.json": packageText, "package-lock.json": lockText, ".npmrc": npmrc }[n],
    );
  const env = {
    PATH: process.env.PATH,
    NODE_AUTH_TOKEN: "must-not-reach-npm",
    GH_TOKEN: "x",
    DATABASE_URL: "must-not-reach-npm-db",
  };

  it("uses the scratch repository for both setup and verification inside a Git hook", () => {
    const parent = mkdtempSync(join(tmpdir(), "pi-hook-"));
    dirs.push(parent);
    const index = join(parent, "index");
    writeFileSync(index, "parent index");
    vi.stubEnv("GIT_DIR", join(parent, ".git"));
    vi.stubEnv("GIT_WORK_TREE", parent);
    vi.stubEnv("GIT_INDEX_FILE", index);
    try {
      const cwd = repo();
      expect(install({ cwd, env, run: runWith(() => 0) })).toBe(0);
      expect(existsSync(join(cwd, ".git"))).toBe(true);
      expect(existsSync(join(parent, ".git"))).toBe(false);
      expect(readFileSync(index, "utf8")).toBe("parent index");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs npm on derived, token-free, .npmrc-free inputs, then restores the exact bytes and proves it", () => {
    const cwd = repo();
    let seen = "";
    const npm: Run = (_f, args, options) => {
      const lock = readFileSync(join(options.cwd, "package-lock.json"), "utf8");
      seen = [
        args.join(" "),
        lock.includes("@masra91"),
        existsSync(join(options.cwd, ".npmrc")),
        JSON.stringify(options.env),
      ].join("|");
      mkdirSync(join(options.cwd, "node_modules", "zod"), { recursive: true });
      return 0;
    };
    expect(install({ cwd, env, run: runWith(npm) })).toBe(0);
    const [args, hasSdk, hasNpmrc, passed] = seen.split("|");
    expect([args, hasSdk, hasNpmrc]).toEqual(["ci --ignore-scripts", "false", "false"]);
    expect(passed).not.toMatch(/must-not-reach-npm|GH_TOKEN|DATABASE_URL/);
    expect(passed).toContain("/cache");
    expect(sameBytes(cwd)).toBe(true);
    expect(
      git(
        cwd,
        "status",
        "--porcelain",
        "--",
        "package.json",
        "package-lock.json",
        ".npmrc",
      ).toString(),
    ).toBe("");
  });

  it("restores the exact bytes when npm fails, and still fails", () => {
    const cwd = repo();
    expect(() => install({ cwd, env, run: runWith(() => 7) })).toThrow(/npm ci failed \(exit 7\)/);
    expect(sameBytes(cwd)).toBe(true);
  });

  it("restores the exact bytes when npm throws", () => {
    const cwd = repo();
    const boom: Run = () => {
      throw new Error("spawn failed");
    };
    expect(() => install({ cwd, env, run: runWith(boom) })).toThrow("spawn failed");
    expect(sameBytes(cwd)).toBe(true);
  });

  it("fails when a @masra91 package ended up in node_modules, even if npm said ok", () => {
    const cwd = repo();
    const npm: Run = (_f, _a, o) => (
      mkdirSync(join(o.cwd, "node_modules", SDK), { recursive: true }),
      0
    );
    expect(() => install({ cwd, env, run: runWith(npm) })).toThrow(/@masra91 package is present/);
  });

  it("fails when anything left the manifests different from git (a tampered restore proof)", () => {
    const cwd = repo();
    const dirty: Run = (file, args, o) =>
      file === "npm"
        ? 0
        : (writeFileSync(join(o.cwd, "package.json"), `${packageText} `),
          gitStatus(file, args, o.cwd));
    expect(() => install({ cwd, env, run: dirty })).toThrow(/differ from git/);
  });

  it("fails when git reports a difference, e.g. an uncommitted source change", () => {
    const cwd = repo();
    writeFileSync(join(cwd, "package.json"), `${packageText}\n`); // a dirty tree is not "exact source"
    expect(() => install({ cwd, env, run: runWith(() => 0) })).toThrow(/differ from git/);
  });

  it("rejects bad manifests before touching any file or running npm", () => {
    const [pkg, lock] = edit(
      (_p, l) => (l.packages["node_modules/zod"].resolved = "https://example.com/z.tgz"),
    );
    const cwd = repo({ "package.json": pkg, "package-lock.json": lock, ".npmrc": npmrc });
    let called = false;
    expect(() => install({ cwd, env, run: runWith(() => ((called = true), 0)) })).toThrow(
      /not from/,
    );
    expect(called).toBe(false);
    expect(readFileSync(join(cwd, "package-lock.json"), "utf8")).toBe(lock);
  });

  it("works without an .npmrc and does not create one", () => {
    const cwd = repo({ "package.json": packageText, "package-lock.json": lockText });
    expect(install({ cwd, env, run: runWith(() => 0) })).toBe(0);
    expect(existsSync(join(cwd, ".npmrc"))).toBe(false);
  });
});
