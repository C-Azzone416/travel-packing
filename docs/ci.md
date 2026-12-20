# CI (#3, #91, #98)

## Package access during #455 containment

**Do not merge to `main` (including a release) unless the required `ci` is green.** Red `ci` is never full validation.
The one exception is the intentionally red bootstrap: a `develop` containment PR may merge only after author, fresh
separate QA, then security review, and every status check GitHub actually requires (none are required on `develop`
today). Protected-push `ci` must then validate it, and nothing deploys until that run is green. This changes no GitHub
rule and allows no `main` bypass. GitHub may still allow a merge unless rulesets enforce it; verify those separately.

Draft, ready, same-repository, fork and Dependabot PRs run the same public scans on open,
synchronize, reopen and ready-for-review events. Only `scan` and the required `ci` run. Neither installs dependencies,
restores caches, deploys or requests package access. `scan` uses the read-only GitHub token. `ci` fails explicitly
even when both scans pass. Marking ready, retrying or providing a local result cannot satisfy the gate. There is no
reviewed PR validation path enabled in this revision.

The six root install job definitions (`mode`, `checks`, `unit`, `build`, `e2e-build`, `e2e`) run only on pushes to
`develop` or `main` and only when `github.ref_protected` is true (an extra fail-closed flag on every one of them, not
branch isolation or proof of strong review rules: the rulesets may mark every branch protected. The boundary is the exact
`develop`/`main` ref guards plus the environment's branch policy; an unprotected ref skips them and `ci` fails). Each runs in the GitHub environment `reviewed-package-ci` with `deployment: false` (no deployment
object). The environment allows only `develop` and `main`, has no admin bypass and holds the one package credential as
the encrypted secret `REVIEWED_PACKAGE_READ`: a classic `read:packages` token created by the package owner, never a
repository, organization or Dependabot secret, and never present in a pull request job, cache or artifact. It reaches
only `npm ci --ignore-scripts` (setup-node caching disabled); the selected lifecycle scripts run later without it.
The environment has no human approval step. Containment before a protected merge is the agent chain: author, fresh
independent PR review, then security review of the exact head. The checker's rules detect drift in this workflow. **They
cannot restrict an edited workflow on `develop` or `main`**, so review every change that touches a workflow, a manifest
or the environment name as a credential change.

**Pull requests into `main` (the tree bridge).** Every PR to `develop` still ends with a red `ci`. A PR into `main` (for example
a release) runs one extra credential-free job, `bridge` (`scripts/ci-tree-bridge.mjs`, Node built-ins only, read-only
`github.token`, no environment, cache, install, artifact or secret), and `ci` is green only when it succeeds. The bridge reads
GitHub's API and passes only when: the PR is open, ready, same-repository and based on `main`; the merge-ref commit has exactly the
parents `[current main tip, PR head]` and the **same tree as the head**; and the newest `ci.yml` **push** run on `develop` in this
repository whose `head_commit.tree_id` is that tree (any status: queued, running, failed or cancelled counts, newest by
`created_at`, ties to the higher run id) is completed and successful, with `mode`, `scan`, `checks`, `unit`, `build`,
`e2e-build`, `e2e (phone)`, `e2e (desktop)` and `ci` each a success on its latest attempt (a reused or skipped heavy job is not
evidence), and its commit is still in `develop`'s history. The whole run must be `success`, so a failed Preview deploy keeps the
bridge red. Everything is rechecked once more before accepting. No retries or polling: an API error, malformed metadata or a search
that cannot establish the newest matching run (the list is newest-first, capped at 10 pages) fails closed. The helper is checked
out from protected `develop`, not from the PR, but a PR that edits `ci.yml` can still forge the Actions check: the agent review
chain stays the trust boundary. Because the merge tree must equal the head tree, a release version bump must land on `develop`
and pass there first; then refresh the release branch to that validated tree. This does **not** fix deploy credentials (below).

**Deploy installs (stage 3a).** `deploy-vercel.yml` restores no npm cache. **Production** builds with feedback, so one install step
receives the read-only `PRODUCTION_PACKAGE_READ` secret (a `read:packages` token covers every package the owner can read: use a dedicated,
short-lived token with no repository scope); only that step is passed it, and the runner's memory stays inside the trusted, pinned, reviewed
code boundary. **Preview** holds none and installs anonymously
from the public registry through `scripts/public-install.mjs`: it derives manifests without the one private dependency (the SDK,
which Preview does not contain; any other non-public URL or missing integrity hash is rejected), hides `.npmrc` only for
`npm ci --ignore-scripts` with no credential in the environment, then always restores the exact original bytes and proves
`git diff` is clean and `node_modules/@masra91` absent before anything builds. Preview omits feedback
(next.config.ts stubs it exactly like Production), so its deploy no longer fails closed at install. The CI jobs that build with
the SDK present are unchanged and still need the reviewed package credential; this change does not touch them. No CI secret is
copied into `preview` or `production`.

**Flagged Production builds in CI (feedback stage 2).** Every Production **deploy** through the reviewed workflow sets `FEEDBACK_PRODUCTION_BUILD=1` (notes only, screenshots
off). CI's control builds and the default `build:production` script stay unflagged and feedback-free on purpose. This describes the staged release; it is not a claim that it works live, and the live deployment has not been verified or changed. The `build` job (SDK present, `reviewed-package-ci`) therefore keeps the unflagged control builds, which must stay
feedback-free (`check:no-feedback-in-build`), and also builds Production flagged with both bundlers (`build:production-feedback`,
`build:production-feedback:webpack`, screenshots off). Each flagged build must contain every Framebriar UI, server-route and SDK-chunk
marker and no browser credential code (`check:production-feedback-in-build`), and still pass the capture, e2e-only and client-bundle
scans. They run before the Preview output, which replaces `.next` and stays last. The checker's own tests use synthetic marker text only;
the proof that a real flagged artifact passes needs the SDK and runs in that job.

### Activation checklist

1. Independent QA, then security review of the exact head. A successful `develop` push can deploy Preview; keep the
   release lane and Production separate.
2. The owner confirms the environment (branches `develop`/`main`, no admin bypass, no PR-job access) by metadata only,
   inventories secret names without values, and the issuer confirms old credential revocation, grants and expiry.
   Do not assume a package grant to this public repository excludes forks. Do not add a Dependabot secret.
3. Staging is not activation. Once the exact `main`/`develop` environment policy is verified (it is, and the secret
   count is still 0), the package owner may stage the new token in `reviewed-package-ci` as `REVIEWED_PACKAGE_READ`
   while fresh reviews finish. No protected merge of the new consumer happens until QA and security pass. No agent
   handles the value. If an assumption fails, remove the secret and revoke the token.
4. [`tools/reviewed-ci`](../tools/reviewed-ci/README.md) is a deferred, inactive design for a human-approved workflow.
   It is not part of this path. See [#455](https://github.com/C-Azzone416/travel-packing/issues/455).

## Shape

Parallel jobs in one workflow (`.github/workflows/ci.yml`):

| Job         | Runs in                 | What                                                                                                                                                                                                                                       |
| ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bridge`    | PR into main            | Tree evidence from a green full develop push run (above).                                                                                                                                                                                  |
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
  (or successful). During containment, PRs skip `mode` and fail `ci`, including drafts, except a ready same-repository PR into `main` whose `bridge` succeeds.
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
