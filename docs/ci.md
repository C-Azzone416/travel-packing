# CI (#3, #91, #98)

## Package access during #455 containment

**Do not merge while `ci` is red.** This is a procedural gate. GitHub may still allow a merge unless branch
protections or rulesets enforce it. Verify those settings separately.

Draft, ready, same-repository, fork and Dependabot PRs run the same public scans on open,
synchronize, reopen and ready-for-review events. Only `scan` and the required `ci` run. Neither installs dependencies,
restores caches, deploys or requests package access. `scan` uses the read-only GitHub token. `ci` fails explicitly
even when both scans pass. Marking ready, retrying or providing a local result cannot satisfy the gate. There is no
reviewed PR validation path enabled in this revision.

The six root install job definitions run only on pushes to `develop` or `main`. They use
`FRAMEBRIAR_PACKAGES_TOKEN` only for `npm ci --ignore-scripts` with setup-node caching disabled. The selected
lifecycle scripts run later without package credentials. These jobs rely on the pushed files being trusted.
The checker's rules detect drift in this workflow. **They cannot restrict a repository secret, prevent an edited
workflow from referencing it or fix previous workflow revisions.**

### Owner approval and activation

1. Review the exact change independently in QA, then security. Review the trusted-branch bootstrap separately.
   A successful `develop` push can deploy Preview. Keep the release lane and Production separate.
2. Inventory secret names, placement, consumers, restrictions, issuer, scope, expiry, sharing and package grants
   without retrieving values. Include Actions, Dependabot, deployment and any wider organization grants.
   Verify actual branch and environment protections and required reviewers before trusting them.
3. With owner approval, stop affected queued or running jobs, remove broad PR access and have the issuer revoke
   or rotate the old credential. Verify old reruns cannot recover access. Inspect prior cache and artifact access
   and agree on cleanup, including the [deploy cache](deploy.md). Record the evidence window and gaps.
   Do not assume a package grant to this public repository excludes forks. Do not add a Dependabot secret.
4. Keep installs blocked until a separately reviewed, branch-restricted replacement is authorized for trusted
   consumers. Removing a repository secret can also block push checks and deploy installs. Roll back by keeping
   access disabled. Never restore repository-wide access to make a check green.
5. Before enabling PR validation, require a trusted, manually approved workflow bound to the exact head, base,
   workflow revision and manifest hashes. Verify again after approval and before accepting evidence. Validate file
   types, permitted registries and SDK pin/integrity before fetching from trusted inputs with isolated npm config,
   home and cache. Disable scripts, clean up even on failure and remove credentials before checking out or running
   target code. No deploy capability, application secrets, public dependency exports or shared caches.
6. Prove that the required gate verifies trusted run identity, every required job and artifact provenance for
   that exact revision. Reject missing, changed, stale, failed or partial evidence. Preserve full test and build
   coverage and keep unrelated checks required. See [#455](https://github.com/C-Azzone416/travel-packing/issues/455)
   for activation and negative tests.

## Shape

Parallel jobs in one workflow (`.github/workflows/ci.yml`):

| Job         | Runs in                 | What                                                                                                                                                                                                                                       |
| ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scan`      | every run               | gitleaks with full history, then pinned actionlint.                                                                                                                                                                                        |
| `mode`      | push                    | Decides `full` or `reused` (below). Every heavy job waits for it.                                                                                                                                                                          |
| `checks`    | push, after scan        | Repo hygiene, workflow contract, dependency audit, locked CLI install, lint, typecheck.                                                                                                                                                    |
| `unit`      | full                    | Unit tests with the 90% coverage gate.                                                                                                                                                                                                     |
| `build`     | full                    | The production builds (Turbopack and webpack), each with the e2e-code check and the client-bundle secret scan.                                                                                                                             |
| `e2e-build` | full                    | The app built WITH the e2e-only code (`npm run build:e2e`), uploaded once as a one-day artifact. Never deployed.                                                                                                                           |
| `e2e`       | full, after e2e-build   | Phone (a real iPhone profile in **WebKit**, the `@device` specs) and desktop (**Chromium**, every spec), **at the same time, each on its own runner** with its own in-memory database; both download the build. See [docs/e2e.md](e2e.md). |
| `ci`        | always (`if: always()`) | **The one required check.** Needs every job above; see below.                                                                                                                                                                              |
| `deploy`    | push to `develop` only  | `needs: ci`, calls `deploy-vercel.yml`. Nothing waits idle for CI. Production stays a manual, owner-only, SHA-typed run.                                                                                                                   |

- **`ci` is the stable name** read by the review gate (`npm run ci:gate`), the production release check and the deploy. Adding or
  renaming the jobs above it never changes what is required. It decides from the mode: **full** needs every job `success` (a
  skipped or cancelled job is a failure); **reused** needs `mode`, `scan` and `checks` to succeed, and the heavy jobs skipped on purpose
  (or successful). During containment, all PRs skip `mode` and fail `ci`, including drafts.
  `src/tooling/workflow-check.test.ts` runs the real step script for every combination.
- Running phone and desktop on **one** 2-core runner was tried (#91) and broke the app's server; separate runners are what make
  the split work. The browser download is cached by Playwright version.
- **Concurrency:** a new push to a pull request cancels its older run. A push to `develop` never cancels a run (it may be deploying).
- vitest uses threads (about 19% less CPU, same tests and coverage).
- `npm run check:workflows` enforces all of this with a mutant test per rule: the job set, every heavy job gated on the mode, gitleaks
  first, the e2e matrix being exactly phone and desktop on separate runners, the artifact being named, hidden-file-inclusive and
  one-day, the production build never carrying the e2e flag, and the deploy workflow never touching an artifact.

## Modes

On pushes to `develop` or `main` the `mode` job uses `scripts/ci-mode.ts`. It defaults to `full`.
Reuse requires an identical tree and successful latest CI on the exact PR head. Blocked PRs cannot supply it.

**The reuse rule needs the pull request to be up to date with develop when it is merged.** The original full PR workflow
validated a merge of the head with develop. A squash merge produces the same files as the head only when develop has
not moved since the head last contained it. If develop moved, the trees differ, the mode is
`full`, and nothing is reused (that is what happened on `6125273`). `src/tooling/ci-mode-squash.test.ts` proves both cases with
real git, including that the pull request's head is fetched by id into a clone that never had it.

Full = the quick checks plus unit tests with the 90% coverage gate, both production builds (Turbopack and webpack) each with
the e2e-code and client-bundle secret scans, and phone + desktop e2e (with the a11y checks), all as parallel jobs.

## Verify locally first (#95)

CI confirms; it is not where bugs are found.

- `npm run verify` runs what full-mode `ci` runs, cheapest first, stopping at the first failure: gitleaks (only if installed
  here), actionlint (also optional locally), repo hygiene, workflow contract, audit, lint,
  typecheck, unit tests with the 90% coverage gate, both production builds with their bundle scans, the e2e build, and phone + desktop e2e
  run one after the other from that build (`CI=1`, default port 3102; an `E2E_PORT` / `E2E_DB_PORT` already set in your environment wins, so two verifies on one machine can run side by side: `E2E_PORT=3199 E2E_DB_PORT=5699 npm run verify`). It ends with a short summary naming the head commit; paste it into the pull request.
- `npm run verify:quick` is everything before the builds (it still includes the unit tests and coverage gate).
- A **pre-push hook** runs `verify:quick`. `npm install` turns it on (`prepare` points git at `.githooks`).
- `check:workflows` (so CI too) fails when `ci.yml` and `verify` run different checks or in a different order (`build:e2e`, then `test:e2e`), so they cannot
  drift. Adding a check means adding it to both (`src/tooling/verify.ts`).
- The local run is in addition to CI, never instead of it.

## Working with it

Keep PRs in draft during containment. Do not rerun historical workflows or override the blocked gate.
Require fresh review and the latest green `ci` on the exact head before merge. Confirm with
`npm run ci:gate -- <pr number>` only once protected validation is operational.

## Historical wall time

Before: a full `ci` run took about 19 minutes (one serial job, develop `6125273`).

After (first green run on the parallel jobs, PR #104): **8 min 21 s** end to end. Per job (start offset, duration):

| Job             | Starts at | Takes |
| --------------- | --------: | ----: |
| `mode`          |      +3 s |  46 s |
| `checks`        |      +3 s |  71 s |
| `build`         |     +52 s |  77 s |
| `unit`          |     +51 s | 152 s |
| `e2e-build`     |     +52 s |  66 s |
| `e2e (desktop)` |    +120 s | 325 s |
| `e2e (phone)`   |    +120 s | 376 s |
| `ci`            |    +498 s |   2 s |

The critical path is `mode` (46 s) then `e2e-build` (66 s) then the slower e2e job. Everything else finishes inside it.

## Guardrails

`npm run check:workflows` (run in CI, with `actionlint`) fails when: an action is not pinned to a full SHA; `ci.yml` has a job
outside the set above; a heavy job is not gated on the mode or a cheap check is; gitleaks or the audit is weakened; the `ci`
summary does not need every job, can be skipped, or would pass a draft; the e2e matrix is not exactly phone and desktop on
separate runners, or one of them is sharded or serialised; the production build carries the e2e flag or uploads anything;
the e2e artifact is wrong; a PR job references package auth, or a gate uses `continue-on-error`; the deploy does not need
`ci` (and only `ci`), can run for a pull request, or polls; or the deploy workflow touches an artifact or grows a `push`
trigger. Each rule has a mutant test in `src/tooling/workflow-check.test.ts`.
