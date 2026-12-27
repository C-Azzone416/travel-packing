// Offline contracts used by the locked NFT and Python-analysis builders.
// Run after npm ci --prefix tools/vercel-cli --ignore-scripts:
// node --test tools/vercel-cli/compatibility.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { match } from "minimatch";

const require = createRequire(import.meta.url);
const nft = createRequire(new URL("./node_modules/@vercel/nft/package.json", import.meta.url));
const python = createRequire(
  new URL("./node_modules/@vercel/python-analysis/package.json", import.meta.url),
);
const { glob } = nft("glob");
const root = mkdtempSync(join(tmpdir(), "cli-glob-contract-"));
after(() => rmSync(root, { recursive: true, force: true }));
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
