// The packages compiled into the locked CLI's own scripts. `npm audit` and Dependabot cannot see them, so the list is kept in
// bundled-packages.json, and the compatibility tests fail when it changes: a CLI upgrade then shows what it brings in.
// Usage (after npm ci and harden.mjs): node tools/vercel-cli/inventory.mjs --write
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const modules = fileURLToPath(new URL("./node_modules", import.meta.url));
export const inventoryFile = new URL("./bundled-packages.json", import.meta.url);

export const installedFiles = () =>
  readdirSync(modules, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/** { "name@version": [the installed packages whose scripts contain it] }, read from the path labels the bundler leaves. */
export function bundledPackages(files = installedFiles()) {
  const found = new Map();
  const label =
    /node_modules\/\.pnpm\/((?:@[a-z0-9._-]+\+)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/g;
  for (const file of files.filter((name) => /\.[cm]?js$/.test(name))) {
    const [scope, name] = relative(modules, file).split(/[\\/]/);
    const owner = scope.startsWith("@") ? `${scope}/${name}` : scope;
    for (const [, id] of readFileSync(file, "latin1").matchAll(label)) {
      const key = id.replace("+", "/");
      found.set(key, (found.get(key) ?? new Set()).add(owner));
    }
  }
  return Object.fromEntries(
    [...found.keys()].sort().map((key) => [key, [...found.get(key)].sort()]),
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packages = bundledPackages();
  if (process.argv.includes("--write"))
    writeFileSync(inventoryFile, `${JSON.stringify(packages, null, 2)}\n`);
  console.log(`${Object.keys(packages).length} package versions are bundled in the locked CLI`);
}
