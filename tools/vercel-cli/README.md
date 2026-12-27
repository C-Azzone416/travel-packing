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

The CLI remains at 64.5.0. Existing overrides cover `js-yaml`, `path-to-regexp`, `smol-toml`, `ajv`, `undici`, and `zod`.
The tar override is now 7.5.24 (a same-major patch); semver 6.x and 7.x are pinned to 6.3.2 and 7.8.6 respectively.
Targeted overrides now move glob 13.x to 14.0.9 and minimatch 10.x to 11.0.28. The older minimatch 3.x used by
`@ts-morph/common` is outside those advisory ranges and remains unchanged. Both replacement packages support the Node version
in `.nvmrc` and CommonJS consumers. Offline compatibility tests exercise NFT asset/dynamic-require/shared-library glob
patterns (including hidden files, ignored `node_modules`, and directory exclusion), an actual NFT trace, and Python workspace
member/exclude matching. Run them after installing the CLI:

```sh
node --test tools/vercel-cli/compatibility.test.mjs
```

These changes **do not make the CLI graph audit-clean**: tar advisories still require 8.x. A global tar 8 override is unsafe:
`@vercel/fun` and `@mapbox/node-pre-gyp` expect `tar.extract(options)` to return a writable Node stream, while tar 8 returns a
Promise and requires an input or file. Upstream consumer changes are needed. Do not infer safety from the CLI version or a
platform omitting optional builders. Offline tests do not prove a live Vercel build or deploy.
After any change here, prove the lock with `npm ci --ignore-scripts`, `vercel --version`, `vercel build --help`, and
`vercel deploy --help`. Offline command checks do not replace a build or deploy acceptance check.

The lock must install with the npm shipped with the supported Node in `.nvmrc`. Generate from a clean directory with
npm 11 so optional packages for other platforms remain locked; verify installation on the runner’s npm as well.
The `checks` job in `ci.yml` runs the locked `npm ci`, `vercel --version`, and these six offline compatibility tests
on pull requests into `develop` and protected pushes to `develop` or `main`.
