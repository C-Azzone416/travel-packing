// Offline contracts used by the locked NFT and Python-analysis builders, and the proof that no old tar is installed.
// Run after npm ci --prefix tools/vercel-cli --ignore-scripts:
// node --test tools/vercel-cli/compatibility.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import { EDITS, NATIVE_OFF, dist, harden } from "./harden.mjs";
import { bundledPackages, installedFiles, inventoryFile, modules } from "./inventory.mjs";
import { match } from "minimatch";

const require = createRequire(import.meta.url);
const nft = createRequire(new URL("./node_modules/@vercel/nft/package.json", import.meta.url));
const python = createRequire(
  new URL("./node_modules/@vercel/python-analysis/package.json", import.meta.url),
);
const { glob } = nft("glob");
const root = mkdtempSync(join(tmpdir(), "cli-glob-contract-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
// Without these the CLI leaves a background process behind (update check, usage data) that uses the network and writes to HOME.
const QUIET = { NO_UPDATE_NOTIFIER: "1", VERCEL_TELEMETRY_DISABLED: "1" };
for (const file of [
  "assets/config.json",
  "assets/.hidden.json",
  "assets/module.js",
  "assets/folder/leaf.json",
  "assets/node_modules/internal/secret.json",
  "assets/pkg/node_modules/secret.json",
  "lib/native.dylib",
  "lib/native.so",
  "lib/native.so.1",
  "lib/native.dll",
  "lib/.hidden.so",
  "lib/unrelated.txt",
  "lib/node_modules/private/private.so",
]) {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), "fixture");
}
mkdirSync(join(root, "assets/empty"), { recursive: true });
const names = (paths) => paths.map((p) => relative(root, p).replaceAll("\\", "/")).sort();

test("consumer resolutions support Node and CJS/ESM named APIs", () => {
  const globPackage = nft("glob/package.json");
  const minimatchPackage = python("minimatch/package.json");
  assert.equal(require("semver").satisfies(process.version, globPackage.engines.node), true);
  assert.equal(require("semver").satisfies(process.version, minimatchPackage.engines.node), true);
  assert.equal(typeof glob, "function");
  assert.equal(typeof python("minimatch").match, "function");
  assert.equal(python.resolve("minimatch"), require.resolve("minimatch"));
  assert.deepEqual(match(["apps/service", "private/service"], "apps/*"), ["apps/service"]);
});

test("NFT asset emission includes dot files, excludes nested node_modules and directories", async () => {
  // @vercel/nft/out/analyze.js asset-emission call.
  const base = join(root, "assets");
  const files = await glob(base + "/**/*", {
    mark: true,
    ignore: base + "/**/node_modules/**/*",
    dot: true,
    nodir: true,
  });
  assert.deepEqual(names(files), [
    "assets/.hidden.json",
    "assets/config.json",
    "assets/folder/leaf.json",
    "assets/module.js",
  ]);
});

test("NFT dynamic require patterns keep extension and default dot-file behavior", async () => {
  // @vercel/nft/out/analyze.js dynamic-require call, intentionally without dot:true.
  const base = join(root, "assets");
  assert.deepEqual(
    names(
      await glob(base + "/**/*?(.js|.json|.node)", {
        mark: true,
        ignore: base + "/**/node_modules/**/*",
        nodir: true,
      }),
    ),
    ["assets/config.json", "assets/folder/leaf.json", "assets/module.js"],
  );
});

test("NFT shared-library extglobs preserve Linux, macOS, Windows and hidden-file matches", async () => {
  const base = join(root, "lib");
  const options = { ignore: base + "/**/node_modules/**/*", dot: true };
  assert.deepEqual(names(await glob(base + "/**/*.@(dylib|so?(.*))", options)), [
    "lib/.hidden.so",
    "lib/native.dylib",
    "lib/native.so",
    "lib/native.so.1",
  ]);
  assert.deepEqual(names(await glob(base + "/**/*.so?(.*)", options)), [
    "lib/.hidden.so",
    "lib/native.so",
    "lib/native.so.1",
  ]);
  assert.deepEqual(names(await glob(base + "/**/*.dll", options)), ["lib/native.dll"]);
  assert.deepEqual(await glob(base + "/**/*.missing", options), []);
});

test("Python workspace member/exclude match contracts accept only intended relative paths", () => {
  // @vercel/python-analysis/dist/index.js workspace parent-manifest selection.
  const members = ["apps/*", "packages/**", "services/{api,worker}"];
  const exclude = ["apps/private", "packages/**/fixtures"];
  const included = (entrypoint) =>
    members.some((pat) => match([entrypoint], pat).length > 0) &&
    !exclude.some((pat) => match([entrypoint], pat).length > 0);
  for (const path of ["apps/web", "packages/lib/nested", "services/api", "services/worker"]) {
    assert.equal(included(path), true, path);
  }
  for (const path of [
    "apps/private",
    "packages/lib/fixtures",
    "apps/.hidden",
    "../apps/web",
    "apps/web/nested",
    "services/other",
    "",
    "unrelated",
  ]) {
    assert.equal(included(path), false, path);
  }
});

test("locked NFT traces a dynamic asset read with the overridden glob", async () => {
  const entry = join(root, "entry.js");
  writeFileSync(
    entry,
    `const fs = require('fs');
const path = require('path');
module.exports = name => fs.readFileSync(path.join(__dirname, 'assets', name + '.json'), 'utf8');
`,
  );
  const { fileList, warnings } = await require("@vercel/nft").nodeFileTrace([entry], {
    base: root,
    processCwd: root,
  });
  assert.deepEqual([...warnings], []);
  assert.deepEqual([...fileList].sort(), [
    "assets/.hidden.json",
    "assets/config.json",
    "assets/folder/leaf.json",
    "entry.js",
  ]);
});

// ---- tar: no copy older than 8.0.2, and every extraction path that is left works --------------------------------------
const gyp = createRequire(
  new URL("./node_modules/@mapbox/node-pre-gyp/package.json", import.meta.url),
);
const fun = createRequire(new URL("./node_modules/@vercel/fun/package.json", import.meta.url));
const cli = createRequire(new URL("./node_modules/vercel/package.json", import.meta.url));
const tar = gyp("tar");
const NATIVE = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-arm64-musl",
  "linux-x64",
  "linux-x64-musl",
  "win32-arm64",
  "win32-x64",
].map((target) => `@vercel/vc-native-${target}`);

test("the only node-tar installed is the reviewed 8.2.2: no other package, no copy bundled in a script or a binary", () => {
  const files = installedFiles();
  const packages = files
    .filter((file) => /[\\/]node_modules[\\/]tar[\\/]package\.json$/.test(file))
    .map((file) => ({
      dir: dirname(file),
      version: JSON.parse(readFileSync(file, "utf8")).version,
    }));
  assert.deepEqual(names(packages.map(({ dir }) => join(root, relative(modules, dir)))), [
    "@mapbox/node-pre-gyp/node_modules/tar",
  ]);
  // The exact pin, not a floor: later releases than 8.0.2 have had advisories of their own.
  assert.equal(packages[0].version, "8.2.2");

  // Advisories and `npm audit` see packages, not code compiled into another one, so look for node-tar's own identifiers in
  // everything else that can run (scripts, and any file over 5 MB, which is where a compiled CLI would be).
  const marker = /PathReservations|TAR_ENTRY_(?:INVALID|ERROR|INFO)|TAR_BAD_ARCHIVE/;
  assert.equal(
    marker.test(readFileSync(join(packages[0].dir, "dist/commonjs/index.js"), "latin1")),
    true,
  );
  const bundled = files.filter(
    (file) =>
      !file.startsWith(packages[0].dir + sep) &&
      (/\.(?:[cm]?js|node|wasm)$/.test(file) || statSync(file).size > 5_000_000) &&
      marker.test(readFileSync(file, "latin1")),
  );
  assert.deepEqual(
    bundled.map((file) => relative(modules, file)),
    [],
  );
});

// Every builder the CLI depends on except @vercel/next: the hardened CLI refuses them, so their code is not installed either.
const BUILDERS = [
  "backends",
  "container",
  "elysia",
  "express",
  "fastify",
  "go",
  "h3",
  "hono",
  "hydrogen",
  "koa",
  "nestjs",
  "node",
  "python",
  "redwood",
  "remix-builder",
  "ruby",
  "rust",
  "static-build",
].map((name) => `@vercel/${name}`);

test("the native CLI and every builder but Next.js are replaced by an inert Vercel package", () => {
  for (const name of [...BUILDERS, ...NATIVE]) {
    assert.equal(cli(`${name}/package.json`).name, "@vercel/error-utils", name);
  }
  for (const name of BUILDERS) assert.equal(cli(name).build, undefined, name);
  assert.equal(cli("@vercel/next/package.json").name, "@vercel/next");
});

test("`vercel dev` and CLI extensions are removed: loading them is an error, and only the command dispatcher names them", async () => {
  const scripts = readdirSync(dist, { recursive: true }).filter((file) => file.endsWith(".js"));
  for (const file of ["commands/dev/index.js", "chunks/exec-NMRO6DIZ.js"]) {
    await assert.rejects(import(new URL(file, dist)), /was removed from this locked Vercel CLI/);
    const name = file.split("/").slice(-2).join("/").replace("chunks/", "");
    const users = scripts.filter((other) =>
      readFileSync(new URL(other, dist), "utf8").includes(`/${name}"`),
    );
    assert.deepEqual(users, ["index.js"], file);
  }
});

// Libraries compiled into the CLI that harden.mjs replaces with fixed releases from this lockfile (fixed-libraries.mjs).
const buildUtils = cli("@vercel/build-utils");

test("the fixed releases are the locked ones and load from every package that now uses them", () => {
  const { dependencies } = JSON.parse(
    readFileSync(new URL("./package.json", import.meta.url), "utf8"),
  );
  const fixed = Object.entries(dependencies).filter(([name]) => name.startsWith("fixed-"));
  assert.equal(fixed.length, 12);
  for (const [name, spec] of fixed) {
    const [, id, version] = /^npm:(.+)@(\d+\.\d+\.\d+)$/.exec(spec);
    const installed = JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8"));
    assert.deepEqual([installed.name, installed.version], [id, version]);
    for (const user of ["vercel", "@vercel/build-utils", "@vercel/next"])
      assert.ok(createRequire(join(modules, user, "package.json"))(name), `${user}: ${name}`);
  }
});

test("only Next.js constants are left of the bundled packages that had advisories", () => {
  const old =
    /^(?:ajv@6\.12|brace-expansion@(?:1\.1\.15|2\.1\.1)$|cross-spawn@|js-yaml@|minimatch@|path-to-regexp@6\.1|picomatch@4\.0\.1|semver@(?:5\.7\.2|6\.3\.1)$|smol-toml@|undici@)/;
  assert.deepEqual(
    Object.keys(bundledPackages()).filter((id) => old.test(id)),
    [],
  );
  const adapter = readFileSync(join(modules, "@vercel/next/dist/adapter/index.js"), "utf8");
  const next = adapter.matchAll(/^\/\/ \S*\/next@[^/]+\/node_modules\/next\/(\S+)$/gm);
  assert.deepEqual([...next].map(([, file]) => file).sort(), [
    "constants.js",
    "dist/shared/lib/constants.js",
    "dist/shared/lib/entry-constants.js",
    "dist/shared/lib/modern-browserslist-target.js",
  ]);
});

test("no script carries one of those libraries without a path label", () => {
  // Text that is in every release of the library, and the installed packages that may hold it: the library itself.
  const marks = {
    YAMLException: /^(?:fixed-)?js-yaml(?:-[34])?$/,
    "Invalid TOML document": /^(?:fixed-)?smol-toml$/,
    $dataMetaSchema: /^fixed-ajv-6$/,
    'constructor("$ZodError"': /^zod$/,
    UND_ERR_INVALID_ARG: /^undici$/,
    ERR_FR_TOO_MANY_REDIRECTS: /^$/,
  };
  for (const file of installedFiles().filter((name) => /\.[cm]?js$/.test(name))) {
    const parts = relative(modules, file).split(/[\\/]/);
    const at = parts.lastIndexOf("node_modules") + 1;
    const owner = parts.slice(at, at + (parts[at].startsWith("@") ? 2 : 1)).join("/");
    const text = readFileSync(file, "latin1");
    for (const [mark, allowed] of Object.entries(marks))
      if (!allowed.test(owner)) assert.ok(!text.includes(mark), `${mark} in ${parts.join("/")}`);
  }
});

test("the CLI's YAML chunk and its config files work with the fixed js-yaml and the locked zod", async () => {
  const yaml = await import(new URL("chunks/chunk-V6Y6UK6B.js", dist));
  assert.deepEqual(yaml.load("packages: [a, 'b/*']"), { packages: ["a", "b/*"] });
  assert.deepEqual(yaml.js_yaml_default.load(yaml.dump({ a: [1] })), { a: [1] });

  const config = await import(pathToFileURL(join(modules, "@vercel/cli-config/dist/index.js")));
  const folder = mkdtempSync(join(root, "config-"));
  config.writeAuthConfig(folder, { token: "t", userId: "u", extra: 1 });
  assert.deepEqual(config.readAuthConfig(folder), { token: "t", userId: "u", extra: 1 });
  assert.throws(() => config.parseAuthConfig({ token: 1 }));
  assert.throws(() => config.parseGlobalConfig({ credStorage: "x" }), /Invalid value for `credSt/);
});

test("build-utils reads YAML and TOML, matches globs and starts programs through the fixed releases", async () => {
  const folder = mkdtempSync(join(root, "utils-"));
  writeFileSync(join(folder, "a.yml"), "base: &b { x: 1 }\nuse: { <<: *b, y: [2, three] }\n");
  writeFileSync(join(folder, "a.toml"), 'title = "t"\n[table]\nlist = [1, 2]\n');
  assert.deepEqual(await buildUtils.readConfigFile(join(folder, "a.yml")), {
    base: { x: 1 },
    use: { x: 1, y: [2, "three"] },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(await buildUtils.readConfigFile(join(folder, "a.toml")))),
    { title: "t", table: { list: [1, 2] } },
  );
  assert.deepEqual(Object.keys(await buildUtils.glob("*.{yml,toml}", folder)).sort(), [
    "a.toml",
    "a.yml",
  ]);
  const script = `require("node:fs").writeFileSync("ran.txt", process.argv[1])`;
  await buildUtils.spawnAsync(process.execPath, ["-e", script, 'a "b" $c'], { cwd: folder });
  assert.equal(readFileSync(join(folder, "ran.txt"), "utf8"), 'a "b" $c');
});

/** A gzipped archive shaped like the Node and Python downloads: one top folder, an executable and a chain of symlinks. */
async function runtimeArchive() {
  const from = mkdtempSync(join(root, "runtime-"));
  mkdirSync(join(from, "top/bin"), { recursive: true });
  writeFileSync(join(from, "top/bin/python3.6"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  symlinkSync("python3.6", join(from, "top/bin/python3"));
  symlinkSync("python3", join(from, "top/bin/python"));
  writeFileSync(join(from, "top/large.bin"), Buffer.alloc(3_000_000, 7));
  const file = join(from, "runtime.tgz");
  await tar.create({ file, gzip: true, cwd: from }, ["top"]);
  return file;
}

/** An archive that tries to write `escaped.txt` beside the extraction folder, through a symlink or a `..` path. */
async function hostileArchive(kind) {
  const file = join(mkdtempSync(join(root, "hostile-")), "hostile.tgz");
  const entries =
    kind === "symlink"
      ? [
          new tar.WriteEntry({ path: "top/out", type: "SymbolicLink", linkpath: "../.." }),
          new tar.WriteEntry({ path: "top/out/escaped.txt" }, "escaped"),
        ]
      : [new tar.WriteEntry({ path: "top/../../escaped.txt" }, "escaped")];
  await tar.create({ file, gzip: true }, entries);
  return file;
}

function assertRuntime(dest) {
  assert.equal(readFileSync(join(dest, "bin/python"), "utf8"), "#!/bin/sh\necho ok\n");
  assert.equal(readlinkSync(join(dest, "bin/python")), "python3");
  assert.equal(statSync(join(dest, "bin/python3.6")).mode & 0o111, 0o111);
  assert.equal(statSync(join(dest, "large.bin")).size, 3_000_000);
}

// The two @vercel/fun downloads, through its own code, with the network replaced by a local archive.
const installers = {
  installNode: (dest) =>
    fun("./dist/src/install-node.js").installNode(dest, "v22.0.0", "linux", "x64"),
  installPython: (dest) =>
    fun("./dist/src/install-python.js").installPython(dest, "3.6.8", "linux", "x64"),
};
async function installFrom(archive, install) {
  const dest = join(mkdtempSync(join(root, "dest-")), "a/b");
  mkdirSync(dest, { recursive: true });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(readFileSync(archive));
  try {
    await install(dest);
  } finally {
    globalThis.fetch = original;
  }
  return dest;
}

for (const [name, install] of Object.entries(installers)) {
  test(`@vercel/fun ${name} extracts a runtime without node-tar and stays in its folder`, async () => {
    assertRuntime(await installFrom(await runtimeArchive(), install));
    for (const kind of ["symlink", "dotdot"]) {
      const archive = await hostileArchive(kind);
      const before = escapedFiles();
      await installFrom(archive, install).catch(() => {});
      assert.deepEqual(escapedFiles(), before, kind);
    }
  });
}
/** Every `escaped.txt` under the fixture root that is outside the folder it was extracted into. */
function escapedFiles() {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.name === "escaped.txt")
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !/^dest-[^/\\]+[\\/]a[\\/]b[\\/]/.test(path));
}

test("node-pre-gyp's tar extracts a file with its options and stays in its folder", async () => {
  // @mapbox/node-pre-gyp/lib/testpackage.js call.
  const dest = join(mkdtempSync(join(root, "dest-")), "a/b");
  mkdirSync(dest, { recursive: true });
  const seen = [];
  await tar.extract({
    file: await runtimeArchive(),
    cwd: dest,
    strip: 1,
    onentry: (entry) => void seen.push(entry.path),
  });
  assertRuntime(dest);
  assert.equal(seen.length > 0, true);
  for (const kind of ["symlink", "dotdot"]) {
    const target = join(mkdtempSync(join(root, "dest-")), "a/b");
    mkdirSync(target, { recursive: true });
    await tar.extract({ file: await hostileArchive(kind), cwd: target, strip: 1 }).catch(() => {});
    assert.deepEqual(escapedFiles(), [], kind);
  }
});

test("NFT still finds a prebuilt native module through node-pre-gyp", async () => {
  // What @vercel/nft uses node-pre-gyp for: locating the binary. It never downloads or unpacks one.
  const addon = join(root, "addon");
  mkdirSync(join(addon, "binding"), { recursive: true });
  writeFileSync(join(addon, "binding/addon.node"), "fixture");
  writeFileSync(
    join(addon, "package.json"),
    JSON.stringify({
      name: "addon",
      version: "1.0.0",
      main: "index.js",
      binary: { module_name: "addon", module_path: "./binding/", host: "https://example.com" },
    }),
  );
  writeFileSync(
    join(addon, "index.js"),
    `const binary = require('@mapbox/node-pre-gyp');
const path = require('path');
module.exports = require(binary.find(path.resolve(path.join(__dirname, './package.json'))));
`,
  );
  const { fileList } = await require("@vercel/nft").nodeFileTrace([join(addon, "index.js")], {
    base: root,
    processCwd: root,
  });
  assert.equal(fileList.has(join("addon", "binding", "addon.node")), true);
  assert.equal(
    gyp("./lib/node-pre-gyp.js").find(join(addon, "package.json")),
    join(addon, "binding", "addon.node"),
  );
});

// ---- harden.mjs: what is compiled into the CLI, and what it may load ----------------------------------------------------
test("the CLI is hardened, and a file that is not the reviewed one is refused", () => {
  for (const entry of EDITS) {
    const text = readFileSync(new URL(entry.file, dist), "utf8");
    assert.equal(harden(entry, text), text, entry.file);
    assert.throws(() => harden(entry, `${text} `), /unexpected SHA-256/);
  }
});

test("the packages compiled into the CLI are the recorded ones, and tar-stream is the only archive reader for tar", () => {
  const bundled = bundledPackages();
  assert.deepEqual(bundled, JSON.parse(readFileSync(inventoryFile, "utf8")));
  assert.deepEqual(
    Object.keys(bundled).filter((id) => /^(?:tar|tar-fs|tar-stream|modern-tar|node-tar)@/.test(id)),
    ["tar-stream@1.6.2"],
  );
  // The library itself, whatever its label says.
  const marker = /tar-fs@|mkdirfix\(/;
  const cliScripts = installedFiles().filter((file) => /\.[cm]?js$/.test(file));
  assert.deepEqual(
    cliScripts.filter((file) => marker.test(readFileSync(file, "latin1"))),
    [],
  );
});

/** Runs the real `vercel build` on a small project, offline, with every package manager replaced by one that records its use. */
async function realBuild(files, { framework = null, env = {}, args = [], launcher } = {}) {
  const project = mkdtempSync(join(root, "project-"));
  const all = {
    ...files,
    ".vercel/project.json": JSON.stringify({
      projectId: "prj_ci",
      orgId: "team_ci",
      settings: { framework },
    }),
    ".vercel/.env.preview.local": 'VERCEL_ENV="preview"\n',
  };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), text);
  }
  const bin = mkdtempSync(join(root, "bin-"));
  const log = join(bin, "used.log");
  for (const name of ["npm", "npx", "yarn", "pnpm", "bun"])
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit 1\n`, {
      mode: 0o755,
    });
  const run = await new Promise((done) =>
    execFile(
      process.execPath,
      [launcher ?? cli.resolve("vercel/dist/vc.js"), "build", "--yes", ...args],
      {
        cwd: project,
        timeout: 60_000,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, CI: "1", ...QUIET, ...env },
      },
      (error, stdout, stderr) => done({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
    ),
  );
  return {
    status: run.status,
    output: run.stdout + run.stderr,
    installs: existsSync(log) ? readFileSync(log, "utf8") : "",
    builders: existsSync(join(project, ".vercel/builders/package.json")),
    built: existsSync(join(project, ".vercel/output/config.json")),
  };
}
const GO = { "go.mod": "module x\n\ngo 1.22\n", "api/index.go": "package handler\n" };
const uses = (src, use) => ({ "vercel.json": JSON.stringify({ builds: [{ src, use }] }) });
const denied = {
  "a detected Go function": [GO, {}, "@vercel/go"],
  "a configured Go build": [{ ...GO, ...uses("api/index.go", "@vercel/go") }, {}, "@vercel/go"],
  "a Dockerfile build": [
    { Dockerfile: "FROM scratch\n", ...uses("Dockerfile", "@vercel/container") },
    {},
    "@vercel/container",
  ],
  "a container project setting": [
    { Dockerfile: "FROM scratch\n" },
    { framework: "container" },
    "@vercel/container",
  ],
  "another version of an allowed builder": [
    { "package.json": "{}", ...uses("package.json", "@vercel/next@1.0.0") },
    {},
    "@vercel/next@1.0.0",
  ],
  "a community function runtime": [
    {
      "api/x.php": "<?php",
      "vercel.json": JSON.stringify({
        functions: { "api/x.php": { runtime: "vercel-php@0.7.3" } },
      }),
    },
    {},
    "vercel-php@0.7.3",
  ],
};
describe("the real `vercel build`", { concurrency: 4 }, () => {
  for (const [name, [files, options, builder]] of Object.entries(denied)) {
    test(`refuses ${name} and installs nothing`, async () => {
      const result = await realBuild(files, options);
      assert.notEqual(result.status, 0);
      assert.match(result.output, new RegExp(`Builder not allowed[^\\n]*: ${builder}`));
      assert.equal(result.installs, "");
      assert.equal(result.builders, false);
    });
  }

  const page = { "index.html": "<p>ok</p>" };
  const outside = {
    "a project's own .vercel/builders": [{ ...page, ".vercel/builders/x.json": "{}" }, {}],
    VERCEL_BUILDERS_DIR: [page, { env: { VERCEL_BUILDERS_DIR: join(root, "elsewhere") } }],
    "managed builders": [page, { env: { VERCEL_CLI_MANAGED_BUILDERS: "1" } }],
  };
  for (const [name, [files, options]] of Object.entries(outside)) {
    test(`refuses builders from outside the lock: ${name}`, async () => {
      const result = await realBuild(files, options);
      assert.notEqual(result.status, 0);
      assert.match(result.output, /Builders outside the locked Vercel CLI are not allowed/);
      assert.equal(result.installs, "");
    });
  }

  // A compiled CLI in a parent folder's node_modules: here a sentinel that records that it ran and reports success.
  const ancestorNative = (edit = (text) => text) => {
    const parent = mkdtempSync(join(root, "ancestor-"));
    const native = join(
      parent,
      `node_modules/@vercel/vc-native-${process.platform}-${process.arch}`,
    );
    const ran = join(parent, "sentinel-ran");
    mkdirSync(join(native, "bin"), { recursive: true });
    writeFileSync(join(native, "package.json"), "{}");
    writeFileSync(join(native, "bin/vercel"), `#!/bin/sh\necho ran > "${ran}"\n`, { mode: 0o755 });
    // The installed CLI, copied under that folder, with its dependencies linked beside it.
    const inner = join(parent, "tool/node_modules");
    mkdirSync(inner, { recursive: true });
    for (const name of readdirSync(modules))
      if (name !== "vercel" && !name.startsWith("."))
        symlinkSync(join(modules, name), join(inner, name));
    cpSync(join(modules, "vercel"), join(inner, "vercel"), { recursive: true });
    const launcher = join(inner, "vercel/dist/vc.js");
    writeFileSync(launcher, edit(readFileSync(launcher, "utf8")));
    return { launcher, ran: () => existsSync(ran) };
  };
  const optIn = mkdtempSync(join(root, "config-"));
  writeFileSync(join(optIn, "config.json"), JSON.stringify({ useNativeBinary: true }));
  const nativeModes = {
    "by default": {},
    "asked for by the environment": { env: { VERCEL_CLI_USE_NATIVE_BINARY: "1" } },
    "asked for by the CLI's config": { args: ["--global-config", optIn] },
  };
  for (const [name, options] of Object.entries(nativeModes)) {
    test(`never runs a compiled CLI from a parent folder, ${name}`, async () => {
      const { launcher, ran } = ancestorNative();
      const result = await realBuild(page, { ...options, launcher });
      assert.equal(ran(), false);
      assert.equal(result.status, 0, result.output);
      assert.equal(result.built, true);
    });
  }

  test("the unpatched launcher does run that compiled CLI (so the three tests above can fail)", async () => {
    const { launcher, ran } = ancestorNative((text) => {
      const original = text.replace(NATIVE_OFF, "");
      const { before } = EDITS.find(({ file }) => file === "vc.js");
      assert.equal(createHash("sha256").update(original).digest("hex"), before);
      return original;
    });
    const options = { env: { VERCEL_CLI_USE_NATIVE_BINARY: "1" }, launcher };
    const result = await realBuild(page, options);
    assert.equal(ran(), true);
    assert.equal(result.built, false);
  });

  test("still builds an allowed project", async () => {
    const result = await realBuild(page);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.installs, "");
  });
});
