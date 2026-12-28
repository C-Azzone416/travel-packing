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
2. `cd tools/vercel-cli && npm install --package-lock-only --ignore-scripts`
3. Read the lockfile diff and `npm audit` for the new graph before merging (this directory is outside the app's `npm audit --omit=dev`
   gate).

## Overrides

The CLI remains at 64.5.0. Existing overrides cover `js-yaml`, `path-to-regexp`, `smol-toml`, `ajv`, `undici`, and `zod`;
semver 6.x and 7.x are pinned to 6.3.2 and 7.8.6 respectively. Targeted overrides move glob 13.x to 14.0.9 and minimatch 10.x
to 11.0.28. The older minimatch 3.x used by `@ts-morph/common` is outside those advisory ranges and remains unchanged. Both
replacement packages support the Node version in `.nvmrc` and CommonJS consumers.

### tar

Every tar 7 has open advisories; the fixes are in 8.0.0 and 8.0.2. Version 8 is a new API, so one override for all consumers is
unsafe: tar 8's `extract()` returns a Promise, does not accept a piped stream, and ignores `sync: true`. Each consumer is
handled on its own:

| Consumer               | Override              | Why                                                                                                                                                       |
| ---------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@vercel/fun`          | 1.4.1                 | Vercel's own release that replaced tar with `modern-tar`. Used by `vercel dev` only.                                                                      |
| `@mapbox/node-pre-gyp` | `tar` 8.2.2           | NFT uses it only to locate prebuilt binaries, which never calls tar. Its `install` and `package` commands do not work with tar 8; nothing here runs them. |
| `@vercel/container`    | `@vercel/error-utils` | Pins tar 7 in every release so far, and calls `extract({ sync: true })` and then deletes the archive, which breaks with tar 8.                            |
| `@vercel/go`           | `@vercel/error-utils` | Has tar 7 bundled inside its own file, where neither an override nor `npm audit` reaches it.                                                              |
| `@vercel/vc-native-*`  | `@vercel/error-utils` | The optional compiled CLI, with tar 7 inside. The Linux runner installed it but did not run it; macOS did.                                                |

`@vercel/error-utils` is a small Vercel package with no dependencies that is already in this graph; here it is an inert stand-in.
So this CLI **cannot build Go or Dockerfile/buildpack projects** (this app is Next.js only), and it always runs its JavaScript
version, on every platform. Remove a stand-in only when the real package no longer carries tar below 8.0.2.

**An upgrade can hide this instead of fixing it.** From 68.x the CLI normally runs the compiled binary, and in 69.10.0 that binary
still has tar 7 inside. `npm audit` and Dependabot see packages, not code compiled into another file, so their alerts can close
while the old code still runs. The compatibility tests therefore search the installed files as well.

### Compatibility tests

Offline tests exercise NFT asset/dynamic-require/shared-library glob patterns (including hidden files, ignored `node_modules`,
and directory exclusion), an actual NFT trace, finding a prebuilt native module, and Python workspace member/exclude matching.
They also check that the only tar installed is 8.0.2 or later with no older copy bundled anywhere, that the stand-ins are in
place, and that the remaining extraction paths unpack a runtime archive and refuse to write outside their folder. Run them after
installing the CLI:

```sh
node --test tools/vercel-cli/compatibility.test.mjs
```

`npm audit` in this directory reports no vulnerabilities as of 2026-12-27. Offline tests do not prove a live Vercel build or
deploy.
After any change here, prove the lock with `npm ci --ignore-scripts`, `vercel --version`, `vercel build --help`, and
`vercel deploy --help`. Offline command checks do not replace a build or deploy acceptance check.

The lock must install with the npm shipped with the supported Node in `.nvmrc`. Generate from a clean directory with
npm 11 so optional packages for other platforms remain locked; verify installation on the runner’s npm as well.
The `checks` job in `ci.yml` runs the locked `npm ci`, `vercel --version`, and these offline compatibility tests
on pull requests into `develop` and protected pushes to `develop` or `main`.
