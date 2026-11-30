# Save retry storm: diagnosis, fix, and rollout

Investigation: November 30, 2026. Baseline: `187b3a537502bcb4938aa85927cc5047c91b5479`.

The application change is tested and committed. On November 30, 2026, the user authorized the production migration and the `v0.0.11` release. The configured repository is `ggaction/vis-autocomplete`; the incident report used its former repository name.

## Production migration record

The migration was applied at 07:38 UTC on November 30, 2026, using Supabase's migration tool. Its recorded version is `20261130073834`; the repository filename and test reference were aligned with that assigned version. Before application, the deployed function matched the reviewed implementation. After application, inspection confirmed `PT409`, no `40001`, unchanged execute ACLs, `SECURITY DEFINER`, and empty `search_path`. A rollback-only probe using an authenticated role and a random nonexistent project confirmed the conflict code without writing a project. A subsequent activity check found no remaining `save_project` sessions; no connections were cancelled or terminated.

A corrected log query against `event_message` verified **56,682 `40001` revision-conflict entries** between November 29 at 15:50 UTC and the migration. The immediate post-migration window contained three `PT409` conflict entries and no new `40001` entries. This is a bounded observation, not a promise about future traffic; logs can arrive late. A REST permission probe returned the expected unauthenticated denial in approximately 0.5 seconds rather than a pool timeout.

Supabase's migration history was empty before this application even though the older schema already existed. Do not blindly push the repository's historical migrations to this project; reconcile the historical baseline separately first. The release workflow verifies application deployment independently of this migration record.

## Root cause and evidence

There are two independent retry loops, not just an autosave timer problem.

1. **PostgREST transaction retries.** The live `public.save_project` definition raises SQLSTATE `40001` for an application revision mismatch. Read-only inspection of `pg_stat_activity` identified PostgREST **14.18**. Supabase documents an unbounded transaction retry bug in PostgREST 14 for custom functions returning `40001` or `40P01`. The server can repeatedly execute one failed HTTP request; a count of database errors is therefore not a count of browser requests. Advisory locks and occupied pool slots explain why unrelated requests can time out. This is a matching, confirmed prerequisite for the reported incident, not a direct trace tying each historical error to a browser.
2. **Unbounded application retries.** In the baseline `web/cloud/client.js:228–242`, every `40001` moves pending work to a fresh project ID and recursively calls `drainJobs`. Persistent conflicts never reach a terminal state. The outer `drain` at baseline line 271 and the five-second timer also resubmit other failures with no attempt budget or backoff. `draining` only serializes one account instance, not tabs. Revision and payload are recomputed from a shared remote head at send time (baseline lines 221–226), allowing a stale tab to silently rebase a document or change a timed-out operation's request.

The installed Supabase JavaScript transport was also inspected: `@supabase/postgrest-js/src/fetchWithRetry.ts` restricts its automatic retries to GET/HEAD/OPTIONS. It is **not** the source of POST `save_project` retries. The application uses a vanilla JavaScript account lifecycle, not React effects. Auth callbacks, autosave, online/visibility events, thumbnails, and the interval all reach the same drain path.

The supplied incident report counted 52,831 conflicts over approximately 15 hours. The initial query incorrectly looked for the error text inside `log_attributes` and returned no entries. The subsequent deployment investigation queried `event_message` and confirmed the continued storm through the migration (see the production record above). An empty log query or a healthy advisor result does not establish incident resolution.

References:

- [Supabase: high CPU and infinite transaction retries with custom RPC error codes](https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b)
- [PostgREST issue 3673](https://github.com/PostgREST/postgrest/issues/3673)
- [PostgREST custom HTTP status errors](https://docs.postgrest.org/en/stable/references/errors.html)

## Implementation

| Concern | Implementation reference | Behavior |
| --- | --- | --- |
| Database error contract | [Migration](../supabase/migrations/20261130073834_project_save_conflict.sql), line 18 | `revision_conflict` uses `PT409`, mapped to HTTP 409. |
| Editor revision lineage | [client.js](../web/cloud/client.js), `queueSnapshot`, line 211 | Capture expected revision when the edit is queued, not from another tab's newest head when sent. Globally ordered durable queue keys preserve authored revision order. Startup continues pending lineage, or the acknowledged revision, even when the app restores its draft without calling `open`. |
| Serialization | `client.js`, `syncLock`, line 263 | One owner-wide save drain using Web Locks with immediate queued handoff. Browsers without Web Locks use an atomic IndexedDB lease instead. Never combine both: a tab reload can release its browser lock while leaving a stale lease. The fallback lease expires after two minutes if a tab disappears; a heartbeat extends it while active. |
| Frozen operations | `client.js`, `drainJobs`, line 277 | Persist the complete request before network delivery. Retried operation ID, expected revision, document, delta, name, and thumbnail remain identical, even after a late thumbnail or reload. |
| Conflicts | [save-policy.js](../web/cloud/save-policy.js), line 3; `drainJobs` | Recognize `PT409` and legacy `40001` with exact `revision_conflict` message. Persist a terminal state before one bounded remote-document read. Never retry that write automatically. A real serialization failure with a different message remains transient. |
| Transient failures | `save-policy.js`, `failedSaveState`, line 12 | Five automatic attempts total, persisted per project. Exponential delay from five seconds, with 0.75–1.25 jitter and a 60-second base cap. New edits, repeated drains, thumbnail completions, and reloads cannot reset the budget. |
| Cancellation | `client.js`, `stopSync`, line 56; `destroy` | Abort in-flight save requests on account/project lifecycle changes; 30-second request deadline; epoch guards stop obsolete loops. Preserve uncertain work for an idempotent retry. |
| Explicit recovery | `client.js`, `recoverConflict`, line 583 | User requests a separate recovered project. Copy all pending authored revisions durably before removing the original jobs. Preserve the server project. Edits queued during recovery follow the new project. |
| Review UI | [menu.js](../web/cloud/menu.js), `reviewSync`, line 107 | Header “Review sync” and workspace “Pending saves” expose conflicts and paused sync. Conflicts offer “Save my edits as a copy”; other failures offer an explicit retry. |

The migration changes only the error code in the existing function body. `CREATE OR REPLACE` retains its signature and ACLs. It preserves `SECURITY DEFINER`, the empty `search_path`, owner/dataset validation, registered-account enforcement, advisory lock, and idempotency check **before** revision comparison. A repeated successful operation still returns its original revision without another history record. Schema reload notification is included in the transaction.

Distinct authored snapshots remain queued so private revision history is not lost; identical submissions retain the existing deduplication. A terminal conflict blocks its project, not other projects or the independent research outbox. No consent or research payload policy changes are made.

### Compatibility and recovery limits

- Old pending jobs did not record their submitted revision or complete request. They may already have committed before a timeout. The new client preserves these jobs for explicit copy recovery rather than guessing a revision and resending them. This can require review even when the old job would have succeeded.
- A conflict's latest server document is retained locally when the read succeeds. If the read fails, the conflict stays stopped and local edits remain accessible. The UI does not claim to merge two branching chart histories safely.
- A failed or interrupted explicit recovery retains originals until all copied jobs have been persisted. An interruption can leave a separate partial recovery copy; it does not erase the original pending edits. Check Pending saves before starting another recovery.
- Old already-open clients do not participate in the new locks or retry policy. Refresh all active tabs after deployment. Server revision checks remain the final safety boundary across browsers/devices or an expired lease.
- A browser abort does not prove that an upstream transaction stopped or did not commit. Keeping the same operation ID and request is essential. The database migration is required even if the frontend fix is deployed.
- Pending data lives in IndexedDB. Clearing site data before recovery destroys that local safety copy; the update must not clear the outbox.

## Validation

The persistent-conflict regression was run against the baseline client with a safety cutoff after 12 conflict responses. It produced **36 save requests instead of one** before the test failed. The patched client sends **one**, despite 24 queued edits, repeated polling, and a recreated account instance. This is a deterministic mock reproduction of the application loop, not a production load test or reproduction of PostgREST internals.

Regression coverage in [cloud-client.test.js](../test/cloud-client.test.js):

- Ordinary save, revision increment, immutable project identity, offline restoration, rename, copy, and delete fencing.
- Rename after reload and edits appended to a restored offline queue use the correct expected revision. Browser regression testing exposed the old local-head metadata lagging behind the last acknowledged save; startup now restores revision lineage explicitly.
- Persistent legacy and new conflicts; no automatic recovery copies or repeated writes.
- Durable five-attempt budget for 504/PGRST003, backoff, and identical retry requests.
- Committed-but-timed-out operations: no duplicate revisions; subsequent changes use the correct revision.
- Concurrent account clients sharing storage: stale documents conflict instead of silently replacing newer edits.
- A stale fallback lease cannot block a browser that supports Web Locks; busy locks hand off without waiting for the polling interval. Release CI exposed this reload/handoff timing case before application deployment.
- Twenty edits during an in-flight save: max one request in flight and all twenty revisions preserved.
- Project switch/destruction: abort delivery, stop the old loop, retain pending work.
- Failed conflict-document reads, old pending jobs, explicit recovery, and edits arriving during recovery.
- Delayed thumbnails cannot mutate an already-submitted request from another tab.
- Permanent errors pause immediately; only an explicit user retry restarts them.
- A conflicting project does not prevent another project or consented research events from syncing.

[cloud-security.test.js](../test/cloud-security.test.js) applies the migration in PGlite and checks `PT409`, operation idempotency, revision count, unchanged security-definer/search-path settings, anonymous execute denial, ownership/RLS, guest restrictions, and consent behavior. This exercises real PostgreSQL semantics but not a live PostgREST HTTP server.

[test-cloud-auth-browser.js](../scripts/test-cloud-auth-browser.js) exercises the built app in Chromium with a deterministic Supabase transport and real IndexedDB: conflict on a stale rename, refresh, review UI, waiting across an autosave interval without another write, and explicit copy recovery without modifying the original server document. Its existing login, account restoration, dataset, chart, workspace, deletion, and reporting scenarios remain enabled.

Commands:

```sh
node --test test/cloud-*.test.js test/research-*.test.js
npm run build
node scripts/test-cloud-auth-browser.js
npm run check:docs
git diff --check
```

Initial results on November 30, 2026: **92/92 cloud and research tests passed**, including 38 account-client cases; the production build passed; the full Chromium cloud-auth scenario passed, including the new conflict review/reload/recovery flow and existing preview/transition, facet/concat, direct editing, and replay checks. Contributor documentation validation and `git diff --check` also passed. No production write or deployment was performed during that initial implementation.

Release CI subsequently exposed the lock handoff/reload case. After the lock fix, **93/93 cloud and research tests passed** (39 account-client cases), the build passed, and the complete Chromium flow above passed again. The initial `v0.0.11` run stopped at verification, with its release job skipped; all four regression shards passed. The application must only deploy from a tag containing the lock fix and passing the full workflow.

Local evidence is kept under ignored `output/save-retry-storm/` and `output/cloud-testing/`, not committed. Do not interpret these tests as a claim that production is already healthy.

## Deployment procedure — requires explicit approval

1. Obtain approval for the production migration and the user-selected release version. Read the current function definition/ACLs and migration history again; verify the deployed function has not gained unrelated changes since this investigation. Preserve any newer security or validation changes when applying the error-code fix.
2. Apply `20261130073834_project_save_conflict.sql` through the normal Supabase migration process. Do not replay all historical migrations blindly or edit production rows. Confirm the function now raises `PT409` for a revision mismatch and still enforces ownership. Do not deliberately send a stale request to the old `40001` function to test it.
3. Assess existing long-running PostgREST work. A function replacement may not terminate transactions already retrying the old function. If pool contention persists, identify those specific sessions and arrange an approved operational cancellation/restart or Supabase support intervention. Do not broadly kill connections. Supabase also documents upgrading the affected PostgREST version as a mitigation.
4. Release the patched client promptly using the authorized version-tag process in [releases.md](releases.md). No automatic deployment on an ordinary push. During the short migration-first window, old clients can still retry failures periodically, but new RPCs no longer enter the server's `40001` serialization loop.
5. Refresh active tabs. Do not clear storage. Review Pending saves and explicitly preserve conflicting/legacy pending work as copies.
6. Observe new traffic: stale saves return HTTP 409 once and stop; transient failures back off and stop after five attempts; normal saves increment once; repeated operation IDs do not add revisions. Confirm pool waits, PGRST003/504, and `revision_conflict` frequency recover, and ordinary profile and consented research requests succeed. Check across two browsers and a reconnect.

## Rollback

Keep the `PT409` migration in place: rolling it back to `40001` restores the server retry hazard. It does not require a data rollback or table migration. Prefer a forward fix to the client while retaining frozen requests and terminal conflict states. An old-client rollback loses the bounded retry/recovery behavior and does not understand `PT409` as a terminal conflict; it is not a safe incident-resolution strategy by itself. If such a rollback is necessary, coordinate an explicit write-pause/maintenance plan first. Do not delete queued jobs, change expected revisions to force acceptance, disable ownership checks, or remove advisory locking.
