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
The lock also updates glob to 13.0.7. These changes remove specific advisories, but **do not make this CLI graph audit-clean**:
other tar advisories require 8.x, minimatch requires 11.x, and glob requires 14.x. Treat those as unresolved until the
actual builder contracts have been verified; do not infer safety from the CLI version or a platform omitting optional builders.
After any change here, prove the lock with `npm ci --ignore-scripts`, `vercel --version`, `vercel build --help`, and
`vercel deploy --help`. Offline command checks do not replace a build or deploy acceptance check.

The lock must install with the npm shipped with the supported Node in `.nvmrc`. Generate from a clean directory with
npm 11 so optional packages for other platforms remain locked; verify installation on the runner’s npm as well.
The `checks` job in `ci.yml` runs `npm ci` and `vercel --version` on every pull request.
