# Account-scoped Framebriar enrollment: server side (#259, part of #258)

One redeemed Framebriar invitation belongs to one Packed Smart **account**, not to one browser. The signed-in account can send
feedback from a phone and a computer, and after clearing browser storage, without another invitation, until Framebriar's fixed
deadline or a revocation. A different account never inherits it. **Local development, e2e and flagged Production only**: Preview and unflagged builds (CI control builds, the default `build:production`) have no Framebriar server path; every Production deploy through the reviewed workflow is flagged. Not shown to work live until the owner's keys, the real SDK and a receipt exist.

This page is the server half. The browser half (the account-scoped outbox, the Settings UI, logout clearing) is #260. The API contract
the browser builds against is the comment pinned on [#258](https://github.com/C-Azzone416/travel-packing/issues/258).

## What is stored, and where

| Data                                                             | Where                                                           | Notes                                                                                   |
| ---------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Refresh credential, cached access token                          | `framebriar_enrollments.credentials`, **AES-256-GCM sealed**    | Never in the browser, a log, an error, a build artifact or source control               |
| Family deadline, state (`active`/`revoked`/`disabled`), revision | same row, plain metadata                                        | Framebriar is the authority for the deadline; this app never extends it                 |
| A redemption in flight                                           | `framebriar_redemptions` (one per account): the attempt id      | Written **before** the network call; removed in the same transaction as the enrollment  |
| The invitation                                                   | **nowhere**                                                     | Used for one call and discarded; the browser holds it in memory only for a retry        |
| The account generation                                           | `users.generation`, a random uuid set when the user row is made | Part of every key; a recreated account gets a new one, so it can never match an old row |

Both tables reference `users(id, generation)` with `ON DELETE CASCADE`, so a row can only exist for the generation that made it.
(Cascading is a backstop only: account deletion must call `revokeAndEraseEnrollment` first, see below.)

The sealed value is bound to the owner, the generation and the key version as additional authenticated data, so a ciphertext copied to
another account or key version does not open. The browser's local outbox is namespaced by `outboxKey`, a digest of owner and
generation: opaque, per account, never reused, and carrying no owner id or email.

## The key ring: `FRAMEBRIAR_CREDENTIAL_KEYS`

> **Preview omits feedback (option C, #625); a Production deploy through the reviewed workflow is flagged `FEEDBACK_PRODUCTION_BUILD=1` and carries it (staged; not verified live).** No
> Preview build contains the enrollment routes, so the Preview ring is unused (optional, kept until a separate cleanup). A flagged
> Production runtime reads `process.env.FRAMEBRIAR_CREDENTIAL_KEYS` (`src/server/feedback/enrollment-service.ts`). Production feedback
> is notes only (screenshot capture off).

A secret per environment, never shared between them. Format (JSON, one line):

```json
{ "current": "k1", "keys": { "k1": "<base64 of 32 random bytes>" } }
```

Every version in `keys` can open a row; only `current` seals. Up to 8 versions, names `A-Za-z0-9_-`, at most 16 characters.

**Generate** (the output is the whole secret value; do not paste it anywhere but the two places below):

```sh
printf '{"current":"k1","keys":{"k1":"%s"}}' "$(openssl rand -base64 32)"
```

**Where Caroline puts it** (the same value in both places of each environment, as with the other secrets; Production gets its OWN
newly generated ring, never a copy of Preview's):

1. Preview (retained for now): Vercel project, environment **Preview** only, name `FRAMEBRIAR_CREDENTIAL_KEYS`, as a Secret; and GitHub
   **environment `preview`**, secret `FRAMEBRIAR_CREDENTIAL_KEYS`. Optional: Preview deploys carry no feedback, and a missing ring never
   fails a Preview deploy.
2. Production (required for a Production deploy): Vercel project, environment **Production** only, name `FRAMEBRIAR_CREDENTIAL_KEYS`, as a
   Secret (this is what the running function reads, as with `DATABASE_URL`); and GitHub **environment `production`**, secret
   `FRAMEBRIAR_CREDENTIAL_KEYS`. The deploy step "Inject deployment secrets" writes the GitHub value into the pulled env file
   (`vercel pull` cannot read a Vercel Secret), because the build bakes the function environment from that file, and it **stops the
   Production run before anything is built** if the ring is missing or invalid (`scripts/inject-deploy-secrets.ts`, then
   `scripts/check-deploy-env.ts`). The repository cannot prove from here that the Vercel copy exists (a Vercel Secret is write-only);
   the owner puts both, and the first Production enrollment check after release is what shows the runtime has it (status is
   `unavailable` rather than `not_connected` when it does not).

**Preview only: until it exists, or if it is invalid, the deploy still succeeds.** The injection step leaves the variable out, the routes
answer `status: "unavailable"`. Nothing else in the app changes. (Production does not go on without it, see above.) The deploy log says which
case it was (`FRAMEBRIAR_CREDENTIAL_KEYS injected | omitted | invalid`), never the value.

**Rotate:**

1. Add a new version and make it current: `{"current":"k2","keys":{"k1":"…","k2":"<new>"}}`. Update both places and let a Preview deploy
   finish. New seals use `k2`; each existing row is re-sealed under `k2` the next time that account's enrollment is used.
2. Check what is left on `k1`: `select key_version, count(*) from framebriar_enrollments group by 1;`
3. When nothing is on `k1` (or after 30 days, the longest an enrollment lives), remove `k1` from the ring.

**Loss:** a lost or wrong key cannot be recovered, and it is handled in two different ways on purpose:

- **The secret is missing entirely** (the variable is absent, empty or not a valid ring): status is `unavailable`. Nothing is judged or
  erased, because a missing secret is a configuration problem, not lost data. Put the ring back and everything works again.
- **A valid ring is present but cannot open an account's row** (that row's key version was removed from the ring, or the value is a
  different key): status is `needs_reconnect`. The credential is unreachable, so the person redeems a **new invitation**, which
  replaces the row (same attempt-id rules as any redemption, and a compare-and-swap on the row revision so it never overwrites a
  row that changed meanwhile). **Disconnect** also works: it erases the row and answers `revoked: false`, because nothing was revoked.
  The old Framebriar family can no longer be revoked from here; it simply ends at its fixed deadline (30 days). Tell the Framebriar owner
  if you want it revoked from their side.

So recovering from key loss is: generate a new ring (`openssl` command above), set it in both places, deploy, and have each affected
account redeem a new invitation.

## Behaviour that matters

- **Redemption** is exactly-once from the person's side. The attempt id is persisted first. If the answer is lost (timeout, network, 5xx,
  garbage), the invitation may be spent upstream: the status says `redemption: "pending"` and the person retries with the same
  invitation; the server reuses the same attempt id for 15 minutes (Framebriar's idempotency window, **to be verified against the live
  service before release**), so no second invitation is spent and no unknown family is created. Success is reported only after the
  encrypted row is committed. A refusal clears the attempt.
- **Refresh** is coalesced: concurrent requests for one account share one refresh in an instance, a cached access token is reused until
  two minutes before it expires, and across instances every write names the row revision it read and loses cleanly (compare and swap),
  so two phones cannot corrupt the credential. The refresh credential does not rotate (a response that tries to is refused). A Framebriar
  rate limit stops further attempts for that account until it has passed.
- **`needs_reconnect`**: see Loss above. It is only ever reported for an `active`, unexpired row; an expired, revoked or disabled row keeps its own status.
- **Fail closed**: an unreachable Framebriar, key ring or database is `UNCERTAIN`/`UNAVAILABLE`, never a guess. A 401 from Framebriar marks the
  enrollment `revoked`, a 403 `disabled`; the status route then says so and nothing more is sent.
- **The report proxy** talks to one fixed address (`FRAMEBRIAR_ENDPOINT` in `framebriar-client.ts`); no request field names a destination. It
  checks authentication, the trusted origin, a rate limit, the exact content type, and size **while reading**; the game, protocol version,
  report id and build id shape; and for a screenshot the PNG signature, size and SHA-256 against what the report declares. It answers
  `ready` only for a receipt with the same report id and game, and keeps no byte after delivery. Vercel rejects request bodies over about
  4.5 MB before they reach the app, so a large screenshot answers 413 even though the SDK allows 8 MiB: the real limit is part of the
  separately approved Preview check.
- **Preview and unflagged Production**: the whole path is compiled out. `next.config.ts` resolves `@/server/feedback/runtime` to `runtime.disabled.ts` (four
  handlers that answer 404) in every build that is not local development, the e2e build or a flagged Production build (Preview included), and
  `npm run check:no-feedback-in-build` fails any deployable build that contains the marker `framebriar-enrollment-server`.
  A Vercel build output (`.vercel/output`) holds the browser files and function configuration only: its server functions list compiled
  server files (`filePathMap`) that stay in `.next`. The deploy therefore scans **both** (`.vercel/output .next`), and so does the
  `build` CI job, which makes the same Preview output offline (`npm run build:preview-output`: the locked CLI, a placeholder project, no
  token, no login) and runs `check:no-feedback-in-build` on it, so a pull request cannot merge what the Preview deploy would refuse.

## Account deletion (follow-up, not wired here)

`revokeAndEraseEnrollment(ownerId)` in `enrollment-service.ts` is the seam #254's confirmed deletion must call **before** the account row
goes. It revokes the family at Framebriar, then erases every sealed credential, and returns what actually happened:

| Result                                                | Meaning                                                                                                                                                                                        |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ status: "none" }`                                  | Nothing was held.                                                                                                                                                                              |
| `{ status: "erased", revoked, unrevocableAttempts }`  | Gone. `revoked: false` means the family was already dead; `unrevocableAttempts` counts lost-answer redemptions Framebriar cannot revoke without their credential (they end at their deadline). |
| `{ status: "partial", revoked: true, erased: false }` | The family is revoked but the row is still there. Not complete: retry.                                                                                                                         |
| `{ status: "failed", reason }`                        | Nothing changed (`unavailable`, `uncertain`, or `pending-redemption`: a retryable redemption exists). Not complete: retry.                                                                     |

Deletion reports success only for `none` or `erased`. Anything else lands the person in #254's "Finish account closure" recovery and they
retry; there is no background retry queue. Reports already delivered to Framebriar are not deleted (the protocol has no delete-by-account).

## Tests

Synthetic only: `src/server/feedback/__fixtures__/fake-service.ts` stands in for Framebriar (no SDK, no network). Covered: two accounts,
two devices, cleared-browser recovery, account generation non-reuse, expiry/revoked/disabled/quota/unavailable, failed-redemption
recovery with the same attempt id, concurrent refresh, key rotation and loss, the proxy's body/type/size/SSRF/origin rejections, the
deletion seam's partial failures, and that no secret, email or owner id appears in a response, a log line or the database row.

## Production rollout and rollback (data note)

Once a Production enrollment exists, its row and key ring are data that outlive any one build.

- **Rolling back to an older, feedback-free build hides Settings' Disconnect**, while the account-closure gate still keeps the
  enrollment rows blocked (the same precondition as Preview). The rows are not deleted and nothing deletes them silently.
- **Keep the key ring and the rows.** Do not remove `FRAMEBRIAR_CREDENTIAL_KEYS` or rotate it away from versions still in use.
- **Planned rollback:** first land a reviewed rollback that can still clean up, or have the owner disconnect or revoke the enrollment,
  before moving to a feedback-free build.
- **Emergency rollback:** it may be done at once, and the runbook must say plainly that Disconnect is unavailable and the enrollment
  stays held until a build with feedback returns or the owner revokes it with the service.
- **After a receipt test:** clean up the temporary invitation and enrollment through the existing Settings Disconnect, or through the
  owner (Bagel) with the service. This note adds no approval hold and needs no database access.

Production feedback is not shown to work by this documentation or its unit tests: that needs the real SDK, the running runtime and an
actual receipt.
