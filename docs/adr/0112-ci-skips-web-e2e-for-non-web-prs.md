# 0112 — CI Skips Web E2E for PRs That Can't Affect the Web App

- **Status**: Accepted
- **Date**: 2026-12-01
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

The Monday metrics email of 2026-11-30 flagged Supabase log ingestion at 1.07 GB of the 1 GB a Free organization gets per billing cycle ([ADR-0093](./0093-weekly-hosting-usage-readout.md) reads it from the dashboard). The quota belongs to the organization, and both projects are in it: prod (`drafto.eu`) and dev (`drafto-dev`).

Read-only queries of both projects' logs through the Management API (`/v1/projects/{ref}/analytics/endpoints/logs`), day by day for Nov 21–30, showed:

- Dev wrote about 98% of the volume. Prod wrote about 3 MB a day, roughly 0.1 GB a cycle.
- About 95% of dev's events were API gateway logs (`edge_logs`), about 3 KB each, which can't be turned off. Postgres logs were negligible, so the usual levers (`log_statement`, pgAudit, `log_min_messages`) don't apply.
- About 83% of those requests came from GitHub Actions runners: the Next.js server and middleware during `pnpm test:e2e`. Each CI run added about 4 MB, and a busy day had 55 runs.

`ci.yml` ran the full web E2E suite on every PR. Replaying the 64 commits merged since Nov 21 showed that 35 touched only paths the web suite can't exercise: the factory's `scripts/`, `docs/`, `apps/mobile/` and `apps/desktop/`. Over the Free quota, Supabase doesn't bill, but its fair-use rules apply to the whole organization, so CI traffic on dev puts prod at risk too.

## Decision

1. **A PR runs web E2E unless every file it changes is on a skip list.** The list is `isOutsideWebE2e` in `scripts/ci-e2e-needed.mjs`: `docs/`, `.claude/`, `scripts/`, `apps/mobile/`, `apps/desktop/`, Markdown outside `apps/web/` and `packages/`, workflows other than `ci.yml`, the issue templates, and Dependabot and CodeRabbit config. Anything else runs the suite, including the lockfile, root `package.json`, `patches/`, `supabase/`, `ci.yml` itself and any new path. Nothing outside the list can skip E2E, so a missing entry only costs an unneeded run. A wrong entry would skip a run that was needed, so the list holds only paths the web build and suite never read. `.gitignore` is left off for that reason: Tailwind 4's automatic source detection skips gitignored paths, so an ignore rule can change the web app's CSS.
2. **Pushes to `main` and manual runs always run the suite.** Main is the safety net, and the admin specs run only there.
3. **A separate `E2E Scope` job decides.** It runs on `ubuntu-latest`, checks out the PR's test merge commit with its first parent (`fetch-depth: 2`), and lists the diff between them, the same base the migration order check uses. Any doubt (no two-parent merge, a failed diff) answers `needed=true`. It doesn't run inside the Playwright container, so the diff never depends on that image having git.
4. **`E2E Tests` reports success when it skips, never "skipped".** It is a required check. The job keeps running with `needs: e2e-scope` and `if: !cancelled()`, so a failed scope job doesn't skip it. Its new `Check whether this change needs E2E` step turns the secrets check and the scope into one output, and every later step is gated on it, as the secrets check alone gated them before. The factory's required-check helpers (`pr_failing_required`, `classify_failing_required`) therefore see the same conclusions as before, and the `Check for required secrets` step keeps its name for `is_ci_infra_step`.
5. **A change to the decision itself always runs E2E.** The scope job runs the PR's own copy of `ci-e2e-needed.mjs`, so a PR that widened the skip list would otherwise judge itself by the wider list. The script and its one import (`scripts/lib/is-main.mjs`) are therefore exceptions to the `scripts/` rule. The report scan the job runs after a failure isn't: the required `Scripts Tests` job tests it on every PR, and listing its import tree would go stale.
6. **Moves count at both ends.** The diff uses `--no-renames`, so a file moved out of `apps/web/` into a skipped directory still lists its old path, which runs the suite.

## Consequences

- **Positive**:
  - About half the PRs no longer run web E2E against dev, which should roughly halve dev's API logs and keep the organization well under its quota. Those PRs also finish CI several minutes sooner.
  - Fewer concurrent runs share the dev E2E user, which [testing.md](../architecture/testing.md#e2e-data-hygiene) notes as a source of flakiness.
- **Negative**:
  - A PR on the skip list gets no web E2E. If it does break the web app (say, a script the web build reads that the list wrongly covers), the push to `main` catches it, after the merge. The list stays narrow for that reason.
  - Adding a path the web build depends on under a skipped directory needs a change to the list. Its tests (`scripts/__tests__/ci-e2e-needed.test.mjs`) pin both sides.
- **Neutral**:
  - Every CI run has one more short job.
  - The other fix for the quota, moving `drafto-dev` into its own Free organization, is a dashboard step outside this repo. The two work independently.

## Alternatives Considered

- **A job-level `if` that skips `E2E Tests`.** GitHub counts a skipped required check as passing, but the factory's required-check helpers read conclusions, and a `SKIPPED` E2E job would be a new case for each of them to get right.
- **`dorny/paths-filter` or a similar action.** It does the same diff, but adds a third-party action for about 20 lines of logic, and its filters list the paths that match rather than a fail-safe skip list that a script test can pin.
- **An allowlist of paths that run E2E.** A new directory the web app starts using would silently skip E2E until someone remembers the list. The denylist fails the other way.
- **Running E2E less often on `main`.** Pushes are about a seventh of the runs, and `main` is where the admin specs run.
- **Turning down Supabase logging.** The API gateway logs can't be turned off or sampled, and Postgres logging is already a rounding error.
