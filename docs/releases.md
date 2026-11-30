# Batched releases

Ordinary commits and branch pushes run checks **without deployment**. Render's service Auto-Deploy is **Off** and the Blueprint's Auto Sync is **No**. Keep both disabled: a Blueprint sync or manual dashboard deployment can bypass the release workflow.

Only the user decides the release version and timing. Do not create tags during routine development. The release trigger is a stable version tag named `vMAJOR.MINOR.PATCH` on a commit in `main`. The private app's package.json version is not an npm publication version and does not trigger a release.

The save retry fix requires a database migration before its client release. Follow the [save-conflict rollout and rollback procedure](save-retry-storm.md); a frontend-only deployment does not stop PostgREST's existing `40001` transaction retry hazard.

## One-time connection

In GitHub repository Settings → Secrets and variables → Actions, store **RENDER_DEPLOY_HOOK_URL** using this service's private Deploy Hook from Render Settings. This grants Actions permission to deploy this service only. Do not use a workspace-wide API key. Never put the hook in Git, chat, output files or logs, or open it in a browser (GET triggers deployment).

The workflow fails closed if this secret is missing. Storing the secret does not deploy anything. No release tag is created by setup.

## When the user requests a version

1. Merge and verify the intended changes on main. Set `package.json` and `package-lock.json` to the requested version (without `v`); About reads this same version. Push its commits normally.
2. Only after the user names the version, create an annotated tag at the reviewed commit and push **that single tag**. For example, with the user-provided name in `RELEASE_TAG`:

   ```sh
   git tag -a "$RELEASE_TAG" -m "Release $RELEASE_TAG" REVIEWED_COMMIT
   git push origin "refs/tags/$RELEASE_TAG"
   ```

3. GitHub Actions verifies tag/checkout/branch ancestry and the package version, builds, audits production dependencies, runs the full regression suite and cloud browser tests, then builds and starts the production Docker image.
4. The release job rechecks the tag and sends Render the **tagged commit SHA**, never the latest branch commit. It waits for `/healthz` to report that exact healthy SHA before publishing GitHub release notes and `release-manifest.json` with dependency pins.
5. Inspect the workflow result and live app. A failed/timeout deployment does not publish a GitHub release. Render retains its previous successful deployment if the new build fails.

Production release jobs are serialized. Push one release tag at a time and wait for it to finish; GitHub concurrency groups retain only one pending run. Never force-move a released tag. A workflow retry skips a published release, or skips re-deployment if the exact commit is already healthy. If a deploy-hook request had an unknown outcome, inspect Render before retrying. To roll back, explicitly choose the desired commit/version and verify compatibility with the database.

`npm test` discovers every `test/*.test.js` file and runs four processes at a time with a 512 MB heap per process. The exhaustive recommendation audits additionally isolate each named test case; every case still runs, but millions of temporary immutable chart objects and their weak ownership tables are reclaimed between cases. Each process has a ten-minute failure timeout and reports its result immediately. Keep these bounds instead of invoking all files in one unbounded Node run. Production CI and Docker both use Node 22.23.4.

CI partitions the same discovered processes into four disjoint shards, each with two concurrent processes. `TEST_SHARD_INDEX` is zero-based; `TEST_SHARD_COUNT` and `TEST_CONCURRENCY` are validated by the runner. Use `node scripts/test-suite.js --list` to inspect a partition. All four shards and the separate browser/container job must pass before the release job can run.

Tags do **not** automatically apply database migrations or Blueprint configuration changes. Review and apply backward-compatible infrastructure/schema changes separately before releasing a version that needs them. This avoids granting deployment code database-owner access. Changes to runtime assets are included by the normal Docker build.

The first release containing guest access requires the additive guest-permission
migration and Supabase anonymous sign-in setting before the app release. Follow
[the guest access checklist](guest-access.md#before-releasing-this-feature).

Native favicon source: `web/icons/favicon.svg`. Regenerate the committed PNG fallbacks with `node scripts/build-icons.js`; these are required runtime assets, not audit output.

References: [Render deploy hooks](https://render.com/docs/deploy-hooks), [Render automatic deployments](https://render.com/docs/deploys).

### Detailed research history migration

The next release containing research protocol 2 must apply
`supabase/migrations/202610270001_research_v2.sql` before serving the new client.
Follow `docs/research-logging-v2.md` for the one-checkbox consent contract,
gzip endpoint smoke checks, deletion exports and the required retention-job
verification. Ordinary pushes do not apply this migration or deploy the app.
