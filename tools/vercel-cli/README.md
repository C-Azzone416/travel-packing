# The locked Vercel CLI (#208)

The deploy workflow runs the Vercel CLI in steps that hold a production-capable `VERCEL_TOKEN`. A top-level version pin does not
fix the CLI's transitive dependencies, so this directory is its own small package: `package.json` names the one version,
`package-lock.json` locks the whole graph with an integrity hash for every package. The workflow installs it with
`npm ci --prefix tools/vercel-cli --ignore-scripts` and puts `node_modules/.bin` on the PATH; it never runs `npm install`, a global
install or `npx` for the CLI, so nothing is resolved after the locked install. `workflow-check.ts` (run by `npm run check:workflows`
and the unit tests) fails if the workflow, `package.json`, the lockfile and the `VERCEL_CLI_VERSION` pin in the workflow disagree,
if any locked package has no integrity hash or comes from outside the npm registry, or if a global or unlocked install comes back.

## Upgrading

1. Change the version here and `VERCEL_CLI_VERSION` in `.github/workflows/deploy-vercel.yml` together.
2. `cd tools/vercel-cli && npm install --package-lock-only --ignore-scripts`, then update `harden.mjs` (see "Hardening").
3. Read the lockfile diff and `npm audit` for the new graph before merging (this directory is outside the app's `npm audit --omit=dev`
   gate).

## Overrides

The CLI remains at 64.5.0. Existing overrides cover `js-yaml`, `path-to-regexp`, `smol-toml`, `ajv`, `undici`, and `zod`;
semver 6.x and 7.x are pinned to 6.3.2 and 7.8.6 respectively. Targeted overrides move glob 13.x to 14.0.9 and minimatch 10.x
to 11.0.28. The older minimatch 3.x used by `@ts-morph/common` is outside those advisory ranges and remains unchanged. Both
replacement packages support the Node version in `.nvmrc` and CommonJS consumers.

### tar

Every tar 7 has open advisories. They are fixed in 8.0.0 and 8.0.2, but several later 8.x releases have had advisories of their own,
so the pin is **exactly 8.2.2**, the version that was reviewed, not a minimum. Version 8 is a new API, so one override for all consumers is
unsafe: tar 8's `extract()` returns a Promise, does not accept a piped stream, and ignores `sync: true`. Each consumer is
handled on its own:

| Consumer               | Override              | Why                                                                                                                                                       |
| ---------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@vercel/fun`          | 1.4.1                 | Vercel's own release that replaced tar with `modern-tar`. Used by `vercel dev` only.                                                                      |
| `@mapbox/node-pre-gyp` | `tar` 8.2.2           | NFT uses it only to locate prebuilt binaries, which never calls tar. Its `install` and `package` commands do not work with tar 8; nothing here runs them. |
| `@vercel/container`    | `@vercel/error-utils` | Pins tar 7 in every release so far, and calls `extract({ sync: true })` and then deletes the archive, which breaks with tar 8.                            |
| `@vercel/go`           | `@vercel/error-utils` | Has tar 7 bundled inside its own file, where neither an override nor `npm audit` reaches it.                                                              |
| `@vercel/vc-native-*`  | `@vercel/error-utils` | The optional compiled CLI, with tar 7 inside. The Linux runner installed it but did not run it; macOS did.                                                |

`@vercel/error-utils` is a small Vercel package with no dependencies that is already in this graph; here it is a stand-in.
A stand-in alone is not enough: when one of those builders is selected, the unmodified CLI sees the wrong version and runs
`npm install` for the real package, outside this lock. In the same way, when it finds no compiled CLI here, its launcher looks in the `node_modules` of every
parent folder. The hardening below stops both. Remove a stand-in only when the real package has been reviewed and no longer
carries a tar version with known advisories.

### Hardening

`node tools/vercel-cli/harden.mjs` edits sixteen files after `npm ci`: the CLI's own, and those of `@vercel/build-utils`,
`@vercel/next` and `@vercel/cli-config`. The deploy workflow, the CI checks job and `npm run build:preview-output` run it before
they use the CLI. Each file must match its SHA-256 before and after the edit, so an upgraded or altered CLI stops the run instead
of running unpatched.

- **tar-fs is removed.** Vercel compiled tar-fs 1.16.3 and 1.16.5 (GHSA-vj76-c3g6-qr5v) into its scripts. Three
  features used them and now stop with an error: `vercel deploy --archive`, the CLI's self-upgrade, and downloading an example
  project (`vercel init`). Nothing here uses them.
- **Only the JavaScript CLI runs.** The launcher's search for a compiled CLI always finds nothing, whatever the platform default,
  the environment, the CLI's config or a parent folder says. A compiled CLI would ignore every other edit here.
- **Only `@vercel/next` and `@vercel/static` can be loaded.** Any other builder, a pinned version of an allowed one, a project's
  own `.vercel/builders`, `VERCEL_BUILDERS_DIR` and managed builders are refused before anything is resolved. Installing a builder
  at run time is always refused. So this CLI **cannot build Go, Dockerfile, plain Node function or other non-Next.js projects**.
  This holds for the builder loader that `vercel build` and `vercel dev` use in this JavaScript CLI, not for every upstream
  command. `vercel builders preinstall` has its own path; it needs a list of builders that only the compiled CLI contains.
- **`vercel dev` and CLI extensions are removed.** Both files are emptied and stop with an error when loaded. The deploy only uses
  `vercel pull`, `vercel build` and `vercel deploy`.
- **Old bundled libraries are replaced by fixed releases** (`fixed-libraries.mjs`). Vercel compiled old copies of ajv, brace-expansion,
  cross-spawn, js-yaml, minimatch, path-to-regexp, picomatch, semver and smol-toml into these files. The copies are deleted, and the
  official fixed releases are loaded instead. Those are the `fixed-*` dependencies in `package.json`, so `npm audit` and Dependabot
  see them. No library code is patched here, and each stays on the major version the CLI was built with. `@vercel/cli-config`
  contains its modules twice, once with an old zod compiled in; only the copy that uses the locked zod is loaded.

The builders that are refused anyway are not installed either: each one is replaced by the same stand-in as the Go and container
builders, which removes about 170 packages from the lock.

To upgrade the CLI, review the new files, then update the file names, edits and hashes in `harden.mjs`.

### What is still inside the CLI

Vercel compiles hundreds of packages into its scripts, many of them old. `bundled-packages.json` lists the 321 versions found by
their path labels, and the tests fail when that list changes (`node tools/vercel-cli/inventory.mjs --write` updates it). On
2026-12-28 we checked that list against [OSV](https://osv.dev) (#663). Before the hardening above, 30 of 450 versions matched
published advisories. One match is left: `next`, of which `@vercel/next` contains four files of constants and none of the code the
advisories are about. A test fails if any other file of it appears.

Not every copy has a label. js-yaml 4.1.0 and zod 4.1.11 had none and were found by searching for text from the libraries
themselves. The tests repeat that search for six libraries, but a copy of another library without a label could still be missed. So
**do not describe this CLI as free of known vulnerabilities**: what holds is that the known matches were replaced or removed.
Check the list against OSV again on every upgrade.

A scanner that goes by name and version also reports `sandbox` 4.4.0 (GHSA-fm4j-4xhm-xpwx, GHSA-gc25-3vc5-2jf9). Those advisories
are about an unrelated project (gf3/sandbox) that published under the name until 2021. Vercel's own tool (vercel/sandbox) took it over
in October 2025, so they do not apply.

**An upgrade can hide this instead of fixing it.** From 68.x the CLI normally runs the compiled binary, and in 69.10.0 that binary
still has tar 7 and most of the old libraries replaced above inside, where these edits cannot reach. `npm audit` and Dependabot see packages, not code compiled into another file, so their alerts can close
while the old code still runs. The compatibility tests therefore search the installed files as well.

### Compatibility tests

Offline tests exercise NFT asset/dynamic-require/shared-library glob patterns (including hidden files, ignored `node_modules`,
and directory exclusion), an actual NFT trace, finding a prebuilt native module, and Python workspace member/exclude matching.
They also check that the only tar installed is exactly 8.2.2 with no other copy found in any script or large binary, that the
stand-ins, the hardening and the fixed libraries are in place, that the recorded bundled packages have not changed, that the remaining extraction paths
unpack a runtime archive and refuse to write outside their folder, and that the real `vercel build` refuses unsupported builders
without installing anything and never starts a compiled CLI from a parent folder. Run them after installing the CLI:

```sh
node tools/vercel-cli/harden.mjs
node --test tools/vercel-cli/compatibility.test.mjs
```

`npm audit` in this directory reports no vulnerabilities as of 2026-12-28; it sees only the lock. Offline tests do not prove a live Vercel build or
deploy.
After any change here, prove the lock with `npm ci --ignore-scripts`, `vercel --version`, `vercel build --help`, and
`vercel deploy --help`. Offline command checks do not replace a build or deploy acceptance check.

The lock must install with the npm shipped with the supported Node in `.nvmrc`. Generate from a clean directory with
npm 11 so optional packages for other platforms remain locked; verify installation on the runner’s npm as well.
The `checks` job in `ci.yml` runs the locked `npm ci`, `harden.mjs`, `vercel --version`, and these offline compatibility tests
on pull requests into `develop` and protected pushes to `develop` or `main`.
