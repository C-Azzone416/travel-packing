# Framebriar: package access and the fake service (#127, #130)

The stable Preview and exact local development origin can send feedback to the shared Framebriar service through its browser
SDK, `@masra91/framebriar`. A Production deploy through the reviewed workflow carries it as notes only (live once the owner promotes it: [deploy.md](deploy.md)). The SDK source is MIT-licensed and is vendored
verbatim from one pinned commit of its source repository (below). It does not copy the Framebriar service, owner admin tooling,
infrastructure, credentials, invitations or backend configuration into the repository. We consume the SDK and never change the
service here. The contract remains the source repository's `docs/general-feedback-v2.md` and `docs/distribution.md`.

Nothing in this repository holds a token, an invitation or an endpoint credential. Every value below is a placeholder. What
is captured, owner setup and the local delivery check are in [feedback.md](feedback.md).

Account-scoped enrollment held on the server (one invitation per account, not per browser) is described in
[framebriar-enrollment.md](framebriar-enrollment.md).

## The vendored SDK source

Source: <https://github.com/masra91/framebriar> at commit `47e2f8e222804dc1d4c2d4d9b19cb1cdafde1cc4` (`main`). Its root `LICENSE`
and `packages/sdk/LICENSE` are the identical MIT licence, "Copyright (c) 2026 Mason Allen"; no per-file header, `NOTICE` or
third-party file exists there, and none of the files below imports anything outside itself. The licence travels with every copy
(`vendor/*/LICENSE`) and is served with the app as `/third-party/framebriar-LICENSE.txt`. The published npm packages (`0.4.1`,
`0.10.0`) carry `UNLICENSED` and are **not** used: the files were read from the pinned git commit only.

| Tree                                                     | Files                                                                                                              | Why                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vendor/framebriar` (**runtime**, 7)                     | `src/protocol.mjs`, `adapters/browser/{durable-feedback,local-export,migration,queue,storage,submit-feedback}.mjs` | What the app imports (`@masra91/framebriar/protocol` and `/browser/*`, mapped by `tsconfig` paths, Vitest and Next).                                                                                                                                                                                                                                                 |
| `vendor/framebriar-contract-fixtures` (**test only**, 6) | `adapters/browser/{playtest-access,enrollment-store,feedback-runtime,migration,storage}.mjs`, `src/protocol.mjs`   | The real browser access controller, checked against the fake service in `src/test/fake-framebriar.test.ts`. Needs `feedback-runtime`, `storage`, `migration`, `protocol` because the verbatim files import them. Never aliased, never imported by app code, and its credential texts are build markers that must be absent from every Preview and Production bundle. |

Each tree has a `PROVENANCE.json` (git blob id, byte count, SHA-256 of every file); `src/tooling/framebriar-graph.test.ts` fails if
a file differs, an extra file appears, an import leaves the tree, a credential module reaches the runtime tree, or app code imports the
fixtures. The runtime closure contains no browser credential controller, no telemetry, no replay and no cloud or token code.

**Updating:** read the new files from a pinned commit of the source repository (never a published package), replace them verbatim, update
`PROVENANCE.json`, and review the SDK's changelog for the durable outbox contract (`enrollment`, `enrollmentRef`, held reports).

**How the app uses the durable outbox.** Current SDK reports are bound to an enrollment reference and others are held, never sent and
never removed. The app has no browser credential, so `accountEnrollment(outboxKey)` (`account-scope.ts`) answers with the account's own
queue scope as the reference and no token (`getTokenFor` is always `undefined`); the app's custom `send` posts to its own
authenticated route. Reports saved before the binding existed adopt only the reference of the account database they sit in. Limit: the
reference is the app account's (owner and generation), not the Framebriar enrollment's, so reports stay queued and go out under the
account's next enrollment after a disconnect (the behaviour this app has always documented); holding them across a change of Framebriar
identity would need a server field the status route does not expose. `src/features/feedback/outbox-sdk.test.ts` runs the real vendored
outbox over an in-memory IndexedDB to prove retention, account isolation, held reports, no token and no network.

The shared Framebriar backend still owns its Azure Blob storage and the SDK continues to use the existing endpoint/protocol.
This repository neither provisions nor configures Blob storage; runtime service access remains a separate operational setup.

## Preview build and exact-origin boundary

The real feature modules are compiled into Preview, `next dev`, the synthetic e2e build and a **flagged Production build**
(`VERCEL_ENV=production` with `FEEDBACK_PRODUCTION_BUILD=1` in the build process). Only the deploy workflow's build line (and the
matching CI and `verify` builds) sets the flag; `check-deploy-env` refuses it as a deployment setting. `next.config.ts` replaces
every app entry point and the server routes with inert modules in unflagged Production and ordinary non-development builds, for
both Turbopack and webpack. `npm run check:no-feedback-in-build` proves absence after the unflagged builds;
`npm run check:preview-feedback-in-build` and `npm run check:production-feedback-in-build` prove presence after the Preview and
flagged Production builds, with no browser credential code.

A flagged bundle has a runtime boundary too: it is dark unless the server runtime is Production, and it starts only on exactly
`https://packed-smart.vercel.app`. Production's CSP does not allow the Framebriar origin: the browser sends to the app's own
route and the server calls the service.

Preview and development have a second, runtime boundary: the provider starts only when `window.location.origin` is exactly
`https://travel-packing-preview.vercel.app` in a Preview build or `http://localhost:8080` in development. Start local work
with `npm run dev -- --hostname localhost --port 8080`. A different host, scheme or port—including arbitrary Vercel Preview
deployment URLs—shows no feedback UI and starts no access controller, IndexedDB outbox or network work. The stable Preview's CSP
allows only the pinned service endpoint; Azure CORS independently allows only approved app origins.

The e2e build is the sole exception to the port check. It contains the real SDK and talks, through the app's own server, to a
synthetic fake service (see "The e2e upstream seam" below). `NEXT_PUBLIC_E2E_BUILD` is refused in every Vercel environment and
the e2e artifact is never deployed.

## Screenshots: the build switch

Within Preview/local/e2e builds, **screenshot capture** has its own build-time choice,
`FEEDBACK_SCREENSHOTS`:

| Build                                           | Framebriar UI/SDK | Capture code   |
| ----------------------------------------------- | ----------------- | -------------- |
| Stable Preview, exact local development, e2e    | Yes               | Yes by default |
| Unflagged Production                            | **No**            | **No**         |
| Flagged Production (reviewed deploy)            | Yes (notes only)  | **No**         |
| Preview/local/e2e with `FEEDBACK_SCREENSHOTS=0` | Yes               | No             |

When off, `next.config.ts` resolves `@/features/feedback/screenshot-capture` to `screenshot-capture.disabled.ts` (the same
mechanism as the e2e-only modules, for both Turbopack and webpack), so the capture code is not in the bundle at all. Import the
module only by that exact specifier. Guards:

- `npm run build:production` and `npm run build:webpack` build with `VERCEL_ENV=production`; CI and `npm run verify` then run
  `npm run check:no-capture-in-build`, which fails if the module's marker is in `.next`.
- The production deploy builds with `FEEDBACK_SCREENSHOTS=0`, and `check-deploy-env` fails a production environment where the
  variable is set to anything but `0`. A preview may set it to `0` or `1`.

## Sending a report (#132)

The header's Feedback button opens the review sheet (design's #129 section 4). Nothing leaves the device until the person presses
Send, and saving and delivering are different steps with different words:

Whose reports these are (#260): the browser holds **no Framebriar credential at all**. The enrollment belongs to the signed-in
account and lives on the server ([framebriar-enrollment.md](framebriar-enrollment.md)); delivery goes to the app's own
`/api/feedback/reports`, and the server talks to Framebriar. What is written but not yet sent is kept per account: one IndexedDB
database per account, `framebriar-v1-acct-<outboxKey>`, where `outboxKey` is an opaque value from the server (never the email or
user id). Signing out clears that account's unsent notes and screenshots from the device first (Delete unsent reports in Settings
does the same on request) and nothing is delivered while signed out; the server enrollment is not touched, so signing back in is
still Connected. When the provider mounts it also deletes every other account's database and the old per-browser
`framebriar-enrollment-*` / `framebriar-v1-outbox-*` ones, so an account switch without a sign-out click (an expired session)
cannot leave the first account's reports for the second. A queued report is never submitted through another account's session:

- **The server decides.** Every report request carries the `outboxKey` it was queued under (`x-feedback-outbox`,
  `src/lib/feedback-outbox-header.ts`), and the route compares it with the signed-in account's own, current-generation key before any
  credential is read ([framebriar-enrollment.md](framebriar-enrollment.md)). The page's belief about who is signed in is never enough.
- **The page stops first.** Delivery needs the server's newest status answer to name the outbox's own account. That answer is dropped,
  and a report being sent is aborted, the moment it may be out of date: another tab says the account is ending, the page is shown
  again, the connection comes back, or a send is refused as signed out or as another account's. Nothing is sent until the next answer;
  if none comes, or it cannot name the account, the outbox stays open but stopped and the page asks again after 30 seconds, then twice
  as long each time, up to 10 minutes. A tab told that the account is ending does not believe an answer that still names
  that account for 10 seconds, because the message comes before the session really ends. Saving still works meanwhile.
- **Reports from before this check** carry no owner themselves. The account database they sit in names it, so they go out under that
  account or are deleted when another one arrives. The first version's shared, owner-less database is deleted unsent.

**Deleting unsent reports** (Settings, or signing out) is safe across tabs through two things (`outbox.ts`):

- **One lock per account** (Web Locks, `feedback-acct-<outboxKey>`). Sending a report and saving one share it; a delete has it alone. So a
  delete is confirmed only when no tab has a report on its way. A browser without Web Locks keeps no outbox: Feedback says it can't
  save there.
- **One mark**, "a delete was asked for", in the same IndexedDB database as the reports. It is written first and goes in the one
  transaction that removes the reports. Just before a report is sent, under the lock, it must still be in the database with no mark
  there; otherwise, or if that cannot be read, it is not sent. While the mark is there no tab and no later page load sends or saves
  anything for that account, and the next page load, save or "Try deleting again" finishes the delete. Finishing it a second time
  deletes nothing, so a report saved since is safe. Reports with no mark, in a tab that never saw one, do not count as deleted.

A delete that did not succeed is never called one. Settings says the reports are still here, that it could not be confirmed (both: nothing
is sent meanwhile), or, when the browser would not store even the mark, that they may still be sent. In that last case only the open pages
hold them back. Signing out does the same for the account it ends, and for every account kept in the browser when the page has not heard
which one that is; it waits at most 2.5 seconds, and the mark has the rest finished before anything is sent.

Cleared browser storage loses only unsent reports; the account stays connected and a second device needs no new invitation.
The screen shows truthfully: not connected, connected, expired, ended, switched off, rate limited, offline, unavailable (including a
server without its key ring) and needs reconnect.

1. **Saved on this device.** Send prepares the report with the SDK (`prepareLocalFeedback`) and commits it to the durable outbox
   (`createDurableFeedback`, IndexedDB, 10 reports / 32 MiB, kept until delivered or cleared). Only a committed save says "Saved".
   Storage full, unavailable or unconfirmed say so and keep the notes; a retry after an unconfirmed save reuses the same report id,
   so it cannot duplicate. Cancel while saving abandons an uncommitted save.
2. **Received.** The outbox delivers later, with persisted backoff, resuming when the connection comes back (online event, connected
   status, page shown) and the server has confirmed the same account is still signed in. The service's confirmation turns the open sheet into "Received. Thank you." or raises a toast.

Annotation (#266). The review sheet shows the screenshot large (`ScreenshotEditor.tsx`) and the person can mark it. The marks are plain
data in the picture's natural pixels (`annotation-model.ts`: four inks, Undo / Clear drawing with Undo restoring a Clear, bounds on
strokes and points, pointer to natural-pixel mapping with letterboxing, stroke width = 4 CSS px as shown). They live only in the open
sheet's React state, keyed by the outbox scope (`use-annotation-draft.ts`), so cancel, sign-out, an account switch or a second sheet can
never show or attach them; nothing is stored. At Send, `annotation-final.ts` makes the one decision before anything reaches the route or
the outbox: no picture (unticked: nothing is composited), the reviewed Blob untouched (no marks), or `annotation-composite.ts` draws the
strokes (two rings under the ink, so they show on light and dark pictures) onto the natural-size image and exports a PNG. A result that is
larger than 4,000,000 bytes (`screenshot-limit.ts`; exactly 4,000,000 is accepted, 4,000,001 is not) is refused with a recoverable message; it is never shrunk, cropped, sent
without its marks or replaced. The feature is Preview-only like the rest of the feedback UI (the editor has a build marker, so the
unflagged Production absence check covers it and the positive checks require it).

What a report may contain (`capture-policy.ts`): the person's notes, an optional screenshot, and approved codes and numbers only: the
screen code (`trips`, `new-trip`, `trip`, `review`, `staples`, `other`; never the path), a viewport class, the input kind, the app
version, the capture time. No trip names, places, dates, emails or ids. The sheet lists what is sent. Capture is blocked on the sign-in and
account screens (never on Trips, Staples etc.), in the entry point, the sheet context and the capture code itself.

Settings (#273) is captured with its sensitive parts left out **before** the picture is made (`capture-exclusion.ts`). The screenshot is a
clone of the page's DOM, and `html-to-image` asks the capture's `filter` about each node before it clones it, copies its value or reads
its children, so an excluded node and everything in it never exists in any PNG, preview, annotation or upload (nothing is blurred or
covered afterwards, and no unsanitised copy is kept). The contract: `data-feedback-exclude` keeps an element and its subtree out; every
`input[type=password]` is out regardless; `data-feedback-sensitive-portal` on something that exists only while a sensitive dialog is open
(the Close account sheet) means no picture at all while it is open or if it opened during the capture; an identity region
(`data-feedback-identity`, the Account line) must contain its `account-identity` exclusion or the capture is refused. Whenever the
capture cannot be proven clean it returns null and the report goes as text only. The unit tests run the real library over pages with
synthetic canaries and read what it cloned. The browser e2e (`feedback-settings.spec.ts`) paints a magenta canary on the account email row (found by
its text, not by the marker) and a cyan one on an ordinary card, then reads the pixels of the PNG the sheet produced: no magenta, plenty of
cyan. Known limitation, not new: WebKit (Playwright's, so very likely Safari on a phone) takes the picture from the top of the page whatever the
scroll position, because the capture library's scroll offset is not honoured there; what is left out is unaffected, and the phone e2e
uses a screen tall enough for the whole page.

Screenshots follow the build switch above: ticked by default where the Preview/local/e2e build has them (the capture is taken before
the sheet opens so the sheet is not in it). The capture uses `html-to-image` (MIT), imported only by the capture module, so it
is absent from unflagged Production bundles.

## The fake Framebriar service (tests only)

`src/test/fake-framebriar.ts` is an in-process stand-in for the service. It answers the SDK's wire contract: invitation
redeem, refresh, disconnect, report intake, media upload with an upload ticket, and CORS. It validates reports with the SDK's own
`normalizeReport`, so tests exercise the real SDK against it.

- **Two layers.** Unit tests (`src/test/fake-feedback-server.ts` for the app's own routes, this file for the wire) run in process. The
  e2e run uses the same wire fake as a small separate process (below).
- **No network.** The SDK pins its endpoint (`FEEDBACK_ENDPOINT`) and refuses any other, so a test never repoints the SDK. Unit tests
  pass `fake.fetch` as the SDK's `fetchImpl` (and stub the global `fetch` for report delivery). E2E specs call
  `routeFramebriar(context, fake)` from `src/test/fake-framebriar-playwright.ts`, which answers every request to the pinned
  address from the fake inside the Playwright process.
- **Failure modes.** `failNext(route, { kind: "status", status: 429, retryAfterSeconds: 5 })`, `{ kind: "network" }` and
  `{ kind: "malformed" }` for `redeem`, `refresh`, `disconnect`, `report` and `media`; `setOffline(true)`; `revokeAll()`; an
  injectable clock for expiry.
- **Privacy.** It records method, route and status only (never a token, invitation, note or body), and it never logs.
- **It cannot ship.** Nothing in `src/app`, `src/features` or `src/server` imports it. The client-bundle scan
  (`npm run check:client-bundle`) fails the build if its marker, a Framebriar-related secret name (`GITHUB_PACKAGES_TOKEN`,
  `NODE_AUTH_TOKEN`) or a GitHub/npm token shape appears in a client bundle. An invitation looks like any 43-character
  base64url string, so it has no scan pattern; the rule is that nothing stores one, and the SDK clears it after redeeming.
- **Types.** The SDK ships plain `.mjs`; `src/types/framebriar-sdk.d.ts` declares the parts this repository uses. Extend it as the
  integration grows.

A real end-to-end delivery is a manual check at the stable Preview or exact local origin `http://localhost:8080`, after
invitation creation is separately approved. The fake proves the protocol without real user data but is never a substitute for
that bounded check.

## The e2e upstream seam (#260)

The server's Framebriar client talks to one pinned address. In the **e2e build only** (`NEXT_PUBLIC_E2E_BUILD=1`),
`src/server/feedback/e2e-upstream.ts` sends calls to that address to `http://127.0.0.1:$E2E_FRAMEBRIAR_PORT/api` instead (any other
URL is refused), and lifts the per-account redemption limit, because the run connects the same accounts repeatedly. The fake is
`tests/e2e/support/fake-framebriar-server.ts`, a Node process wrapping `createFakeFramebriar()` with control routes under
`/__control/` (health, reset, invite, fail-next, revoke-all, offline, enrollment-ms, counts, delivered), started by Playwright on
`E2E_PORT + 300`. `next.config.ts` resolves the module to `e2e-upstream.disabled.ts` (which returns nothing) in every other build,
and `npm run check:no-e2e-in-build` fails a build that contains its marker `e2e-framebriar-upstream`. The browser needs no routing
any more, so `routeFramebriar` is not used by the feedback specs.

## Production: owner setup and receipt

No package credential is needed anywhere: the SDK is vendored source. The one new secret is the Production
`FRAMEBRIAR_CREDENTIAL_KEYS` ring in Vercel Production ([framebriar-enrollment.md](framebriar-enrollment.md)). The deploy does
not check it, so nothing before the receipt below shows that the running app has a valid ring.

After the owner promotes a staged release ([deploy.md](deploy.md), "Staged Production release"), the signed-in owner (with the Framebriar owner for the game side) connects with a temporary invitation
in Settings, sends one synthetic notes-only report from `https://packed-smart.vercel.app`, confirms "Received. Thank you." and that
it arrived for `travel-packing`, then disconnects in Settings. Until that receipt exists, Production feedback is not shown to work.
There is no anonymous route smoke test: the auth proxy answers `/api` with its own 401 before the feedback route is reached.

**Rollback:** an older, feedback-free build hides Settings' Disconnect while the account's enrollment row, or a pending redemption
row, remains. Revoking at the service stops the access but removes neither row, and either row still counts as a hold on account
closure. Keep the rows and the **original** key ring:

- With the ring missing, Disconnect of an active enrollment fails and keeps the row.
- With a different ring that cannot open the row, Disconnect erases the row **without** revoking the access at the service.
- A pending redemption past its retry window is erased, with a warning that the access could not be revoked.

The dark build's sign-out and closure cleanup do nothing for feedback, so unsent notes already stored in that browser
(IndexedDB) stay there, unseen, until a build with feedback returns or the person clears the site's data.

- **Planned rollback:** first use Disconnect in Settings and confirm that it succeeded. It does not always erase at once: a pending
  redemption can refuse it for up to 15 minutes, and it can fail while the service is unreachable. Send or delete unsent reports
  first.
- **Emergency rollback:** Disconnect is unavailable until a build with feedback and its cleanup is restored. Then use that
  Disconnect (with the service owner for anything it reports as not revoked). Do not delete rows in the database by hand, and do
  not treat a service-side revocation as cleanup.

Account closure cannot currently be enabled in Production (`check-deploy-env` refuses it); nothing here permits it.
