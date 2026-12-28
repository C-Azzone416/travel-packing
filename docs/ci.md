# CI (#3, #91, #98)

## What a pull request can reach (#455)

**Do not merge (to `develop` or `main`, including a release) unless the required `ci` is green on the exact head.**

A pull request into `develop` runs the real validation: `scan`, `mode`, `checks`, `unit`, `build`, `e2e-build` and `e2e`
(phone and desktop). Nothing in that run is worth stealing:

- Every install is the anonymous public `npm ci --ignore-scripts` with setup-node caching disabled. The browser feedback SDK is
  vendored source, not a package, so there is no package credential and none may be added.
- No secret but the read-only `GITHUB_TOKEN`, no `secrets: inherit`, no `environment:`, no write permission, no
  `pull_request_target` or `workflow_run` trigger, no called workflow or deploy. Checkouts set `persist-credentials: false`.
- Nothing deploys. `deploy` runs only for a push to `develop` after a green `ci`, and is the only job that receives secrets.

The jobs no longer use the `reviewed-package-ci` GitHub environment: it admits only `develop` and `main`, held no secret any job
read, and would have rejected a pull request. The workflow just stopped naming it. The environment itself, and anything stored
in the repository settings, is the owner's to change.

**What these rules cannot do.** `npm run check:workflows` and its tests detect drift in this workflow. They **cannot stop a
same-repository pull request from editing the workflow (and the check) and running its own version**, and GitHub gives such a run
every repository-level and organization-level secret it asks for. Such an edit can also raise its own `GITHUB_TOKEN` permissions:
"read-only" is a property of the reviewed YAML, not a limit on an edited one. So **repository-level secrets must not exist**: secrets belong
in the branch-restricted `preview` and `production` environments, which a pull request job cannot enter. Moving or removing any
that remain is a separate owner step that this repo does not perform. Review every change that touches a workflow or a manifest
as a credential change.

**Two workflow files only.** `.github/workflows` may hold `ci.yml` and `deploy-vercel.yml` and nothing else, because the rules
read those two: `check:workflows` fails on any other file there. A new workflow (a production smoke check, say) is added to
`WORKFLOW_FILES` in `src/tooling/workflow-check.ts` by its own pull request, deliberately, with the rules it needs.

A green `ci` on a pull request comes from that pull request's own files, so it is not evidence about a
change to the workflow or its checks; review is.

**Pull requests into `main` (the tree bridge).** A PR into `main` (for example
a release) does not run the install jobs. It runs one extra credential-free job, `bridge` (`scripts/ci-tree-bridge.mjs`, Node built-ins only, read-only
`github.token`, no environment, cache, install, artifact or secret), and `ci` is green only when it succeeds. The bridge reads
GitHub's API and passes only when: the PR is open, ready, same-repository and based on `main`; the merge-ref commit has exactly the
parents `[current main tip, PR head]` and the **same tree as the head**; and the newest `ci.yml` **push** run on `develop` in this
repository whose `head_commit.tree_id` is that tree (any status: queued, running, failed or cancelled counts, newest by
`created_at`, ties to the higher run id) is completed and successful, with `mode`, `scan`, `checks`, `unit`, `build`,
`e2e-build`, `e2e (phone)`, `e2e (desktop)` and `ci` each a success on its latest attempt (a skipped heavy job is not
evidence; a pull request run is never evidence), and its commit is still in `develop`'s history. The whole run must be `success`, so a failed Preview deploy keeps the
bridge red. Everything is rechecked once more before accepting. No retries or polling: an API error, malformed metadata or a search
that cannot establish the newest matching run (the list is newest-first, capped at 10 pages) fails closed. The helper is checked
out from protected `develop`, not from the PR, but a PR that edits `ci.yml` can still forge the Actions check: the agent review
chain stays the trust boundary. Because the merge tree must equal the head tree, a release version bump must land on `develop`
and pass there first; then refresh the release branch to that validated tree. This does **not** fix deploy credentials (below).

**Deploy installs (stage 3a).** `deploy-vercel.yml` holds no package credential and no npm cache. **Preview and Production** both
install anonymously from the public registry through `scripts/public-install.mjs` in one unconditional step the checker pins
exactly: it rejects any `@masra91` dependency, override or lock entry, any non-public URL and any missing integrity hash, hides
`.npmrc` only for `npm ci --ignore-scripts` with no credential in the environment, then always restores the exact original bytes and
proves `git diff` is clean and `node_modules/@masra91` absent before anything builds. Preview keeps its real feedback; the
Production artifact scans are described below. No secret is copied into `preview` or `production`.

### Node version

`.nvmrc` is the single Node source: an exact release (`22.23.4`) that every `actions/setup-node` step reads through
`node-version-file` (the checkers and `src/tooling/node-version.test.ts` reject a loose version). `package.json` and the lock root
say `engines.node: ">=22.23.4 <23"`, the floor of the 22 line of the vendored SDK's engines (`^22.23.4 || ^24.22.1 || ^26.12.1`).
Each job's Node: `mode`, `bridge`, `checks`, `unit`, `build`, `e2e-build`, `e2e` and the deploy `gate` and `deploy` jobs run the
`.nvmrc` release; `scan` and `ci` run no repo Node (gitleaks and actionlint only). The JavaScript actions run their own embedded
runtime (`node24` for checkout, setup-node, cache, upload/download-artifact; `node20` for gitleaks-action), unrelated to `.nvmrc`.
Whether a hosted runner actually offers that exact release is not proven by these files; it is verified on the first hosted run.

**Flagged Production builds in CI (feedback).** The Production deploy sets `FEEDBACK_PRODUCTION_BUILD=1`. The `build` job (the SDK is vendored, so it installs without a package token) therefore keeps the unflagged Production builds, which must stay
feedback-free (`check:no-feedback-in-build`), and also builds Production flagged with both bundlers (`build:production-feedback`,
`build:production-feedback:webpack`, screenshots off). Each flagged build must contain every Framebriar UI, server-route and SDK-chunk
marker and no browser credential code (`check:production-feedback-in-build`), and still pass the capture, e2e-only and client-bundle
scans. They run before the Preview output, which replaces `.next` and stays last. The checker's own tests use synthetic marker text only;
the proof that a real flagged artifact passes is this job's build of the vendored SDK.

[`tools/reviewed-ci`](../tools/reviewed-ci/README.md) is a deferred, inactive design for a human-approved workflow. It is not
part of this path. See [#455](https://github.com/C-Azzone416/travel-packing/issues/455).

## Shape

Parallel jobs in one workflow (`.github/workflows/ci.yml`):

| Job         | Runs in                           | What                                                                                                                                                                                                                                       |
| ----------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bridge`    | PR into main                      | Tree evidence from a green full develop push run (above).                                                                                                                                                                                  |
| `scan`      | every run                         | gitleaks with full history, then pinned actionlint.                                                                                                                                                                                        |
| `mode`      | PR into develop, push             | Decides `full` or `quick` (below). Every heavy job waits for it.                                                                                                                                                                           |
| `checks`    | PR into develop, push, after scan | Repo hygiene, workflow contract, dependency audit, locked CLI install, lint, typecheck.                                                                                                                                                    |
| `unit`      | full                              | Unit tests with the 90% coverage gate.                                                                                                                                                                                                     |
| `build`     | full                              | The production builds (Turbopack and webpack), each with the e2e-code check and the client-bundle secret scan.                                                                                                                             |
| `e2e-build` | full                              | The app built WITH the e2e-only code (`npm run build:e2e`), uploaded once as a one-day artifact. Never deployed.                                                                                                                           |
| `e2e`       | full, after e2e-build             | Phone (a real iPhone profile in **WebKit**, the `@device` specs) and desktop (**Chromium**, every spec), **at the same time, each on its own runner** with its own in-memory database; both download the build. See [docs/e2e.md](e2e.md). |
| `ci`        | always (`if: always()`)           | **The one required check.** Needs every job above; see below.                                                                                                                                                                              |
| `deploy`    | push to `develop` only            | `needs: ci`, calls `deploy-vercel.yml`. Nothing waits idle for CI. Production stays a manual, owner-only, SHA-typed run.                                                                                                                   |

- **`ci` is the stable name** read by the review gate (`npm run ci:gate`), the production release check and the deploy. Adding or
  renaming the jobs above it never changes what is required. For a PR into `develop` and for a push, `ci` passes only in **full**
  mode with `scan`, `mode`, `checks` and every heavy job `success`: a skipped, cancelled, failed or missing job is red, and so is a
  draft (**quick** mode). A PR into `main` passes only on `scan` plus a successful `bridge`.
  `src/tooling/workflow-check.test.ts` runs the real step script for every combination.
- Running phone and desktop on **one** 2-core runner was tried (#91) and broke the app's server; separate runners are what make
  the split work. The browser download is cached by Playwright version.
- **Concurrency:** a new push to a pull request cancels its older run. A push to `develop` never cancels a run (it may be deploying).
- vitest uses threads (about 19% less CPU, same tests and coverage).
- `npm run check:workflows` enforces all of this with a mutant test per rule: the job set, every heavy job gated on the mode, gitleaks
  first, the e2e matrix being exactly phone and desktop on separate runners, the artifact being named, hidden-file-inclusive and
  one-day, the production build never carrying the e2e flag, and the deploy workflow never touching an artifact.

## Modes

The `mode` job uses `scripts/ci-mode.ts`:

- **quick**: a draft pull request. Only `scan`, `mode`, `checks` and `ci` run, and `ci` is red on purpose. Marking the PR ready runs everything.
- **full**: everything else, including **every push to `develop`**. The quick checks plus unit tests with the 90% coverage gate,
  both production builds (Turbopack and webpack) each with the e2e-code and client-bundle secret scans, and phone + desktop e2e
  (with the a11y checks), all as parallel jobs.

There used to be a third mode that skipped the heavy jobs on a `develop` push whose files matched a validated PR head (#91). It was
removed with #455: the `main` bridge accepts only a push run whose heavy jobs all succeeded, so a skipped run would leave a release
with no evidence, and a Preview deploy would have rested on a pull request run that the pull request itself could have edited.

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

Open a PR into `develop` as ready (or mark a draft ready) to run the full validation. Require fresh review and the latest green
`ci` on the exact head before merge, and confirm it with `npm run ci:gate -- <pr number>`. A merge to `develop` validates again
and then deploys Preview.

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

`npm run check:workflows` (run in CI, with `actionlint`) fails when: `.github/workflows` holds anything but `ci.yml` and
`deploy-vercel.yml`; the production green-CI step would count anything but a push run on `main`; an action is not pinned to a full SHA; `ci.yml` has a job
outside the set above or changes its triggers; a job a pull request can reach gains a secret other than `GITHUB_TOKEN`, an
environment, a write permission, a called workflow, a local action, an action outside the reviewed list, a Vercel command other than the locked CLI's install,
`--version` and the offline Preview output scan, or a conditional step; a checkout keeps
its token; an install job stops running on develop PRs or pushes; a heavy job is not gated on the mode or a cheap check is;
gitleaks or the audit is weakened; the `ci` summary does not need every job, can be skipped, reads made-up results, or would pass a
draft or skipped heavy jobs; the e2e matrix is not exactly phone and desktop on separate runners, or one of them is excluded,
sharded or serialised; the production build carries the e2e flag or uploads anything; the e2e artifact is wrong; a gate uses
`continue-on-error`; the deploy does not need `ci` (and only `ci`), can run for anything but a push to develop, or polls; or the
deploy workflow touches an artifact or grows a `push` trigger. Each rule has a mutant test in `src/tooling/workflow-check.test.ts`.
