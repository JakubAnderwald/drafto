# 0109 — Production Release Train

- **Status**: Accepted (amended by [0116](./0116-no-app-change-cards-skip-the-release-train.md): cards with no app changes skip On Beta, and a train with no app changes closes itself; and by [0121](./0121-approved-train-cards-move-to-releasing.md): an approved train's cards move to Releasing with its Release issue; and by [0128](./0128-train-accepts-pr-hosted-config-label.md): the PRs' own `hosted-config-applied` labels can open the train's config gate)
- **Date**: 2026-11-28
- **Authors**: Jakub Anderwald, with Claude Code

## Context

All three stores now accept Drafto into production, so "merged" and "in production" can't keep meaning the same thing. Before this decision:

- **Web went to production at merge.** The Approved drag made `factory-agent.sh --release` squash-merge the PR, and Vercel's Git integration put `main` on drafto.eu straight away. Nothing was staged.
- **The stores never got production from the factory.** `assertBetaOnly` / `PROD_DENYLIST` in `scripts/lib/dispatch-release.mjs` refused every promote and production lane, and the operator ran the promote lanes by hand ([ADR-0040](./0040-app-store-promote-lanes.md)). The Phase D post-merge beta was off.
- **Released didn't mean released.** A merged card went to **Released** with its web change live and its native change on no store. Only a person moved it to Done, and nothing posted a production "Now live". The support agent told a customer "live on drafto.eu now" as soon as a web fix closed.
- **The promote lanes could ship the wrong build.**
  - iOS and macOS `promote` default to the newest build of the version, which can be a pre-merge build of unmerged code (`DRAFTO_INTEST_ISSUE` builds are never tagged).
  - Android had no promote lane. Play's internal track serves the newest upload, which is often a pre-merge build too.
- **Betas run on the production database.** Every beta, the pre-merge ones included, uses the prod Supabase project, and so does a staged Vercel production deployment. A migration is live for testers before any store release.
- **App Store Connect closes a released version's train.** Once a version is on sale, TestFlight refuses new builds of it, so every release needs a version bump before the next beta. #794's desktop beta failed three times for exactly this.
- **Vercel is on the Hobby plan.** A rollback goes only to the immediately previous production deployment, and a promote after a rollback turns auto-assignment of the production domain back on.
- **The native apps have no crash reporting.** Only `apps/web` uses Sentry, so a staged store rollout has no automatic health signal to gate on.

The operator decided four things:

- a release train;
- web waits for the stores;
- automatic plus phased store release;
- the factory bumps the versions.

## Decision

1. **Merged cards collect in a new column, On Beta.** With `FACTORY_TRAIN=1`, `--release` merges a card as before but moves it to **On Beta** instead of Released. It dispatches no Phase D betas and posts "🏭 **Merged — on beta.**", which says nothing about Vercel. A second new column, **Releasing**, holds the train while it rolls out. **Released** now means live in production. `scripts/setup-factory-board.sh` adds both columns, and the four status maps stay in sync: `factory-agent.sh`, `issue-gates.mjs`, `drive-issue.mjs` and `setup-factory-labels.sh`.

2. **One Release issue carries the production approval.** `scripts/lib/release-train.mjs` keeps one open issue labelled `release-train`, titled `Release train — <date>`, on the board in On Beta. It lists:
   - the On Beta cards, and the closed `support` issues that `main`'s commits close;
   - the platforms in the train and their versions;
   - the candidate builds and the staged web deployment;
   - the migrations and `supabase/config.toml` changes in the train;
   - the knobs.

   The operator drags the issue to **Approved**, which approves production for every platform in the train at once. Only the board drag counts, never a comment or an email reply, and only a drag made after the candidates were posted: an issue already in Approved then is moved back to On Beta for a fresh drag. Every factory mode skips a `release-train` issue (`card_opted_out`), so `--release` never tries to merge it, and `/drive-issue` refuses every write to it, `--force` or not.

3. **The factory cuts candidates from `main`.** It cuts once `main`'s head is `FACTORY_TRAIN_QUIET_MIN` (30; 120 until 2026-12-12) minutes old, main CI is green, and at least one app changed since its last production commit. An OWNER `/cut` comment cuts at once.
   - **Platforms** come from the commits since each platform's own last production commit. The factory's version-bump commits don't count. Web is `apps/web/`, `packages/shared/`, `supabase/` and the root dependency files. Mobile and desktop are their app directory, `packages/shared/` and the root dependency files, through `laneRebuildTriggers`.
   - **Native candidates** are ordinary beta builds of the cut commit. They are built in the shared beta build roots through `dispatch-release.mjs`, and read back from the release tags pointing at the cut commit (`mobile@<v>+ios.<N>`, `mobile@<v>+android.<N>`, `desktop@<v>+<N>`), never from "the newest build".
   - **The web candidate** is the Vercel production deployment of the cut commit, which stays staged because "Auto-assign Custom Production Domains" is off.
   - **Re-cuts.** Before approval, a commit after the cut that changes an app re-cuts the train and moves it back to On Beta for a fresh drag. Once approved, a train is never re-cut. A version bump PR's merge commit becomes the cut, and it carries whatever merged while the PR waited, so the train's platforms, cards, support fixes and every app's version are worked out again at that commit. An app that now needs a further bump (a `feat:` merged while a patch bump waited) gets another bump PR before the cut.

4. **The gates are checked at the drag.** In Approved, the factory releases only when:
   - every candidate is ready;
   - the `prod-migrated` label is on the Release issue when the train adds migrations;
   - `hosted-config-applied` is on it when `supabase/config.toml` changed.

   An unmet gate gets one comment per distinct set and is re-checked every tick, and the issue stays in Approved. The factory never pushes a migration to prod. Like `migration-approved` ([ADR-0078](./0078-migration-approval-tied-to-sql.md)), each label covers what the train showed when the factory first saw it: the migrations' names and SQL at the cut, or `config.toml` at the cut. A cut that shows something else takes the label off again, with a comment. That includes a cut where a migration keeps its name but its SQL changed, because `supabase db push` won't re-apply a version production already recorded.

5. **The stores release automatically and phased. Web waits for them.** From bash only (`scripts/release-train.sh`), never from an LLM session, the train runs:
   - **iOS and macOS:** `promote` with the candidate's `build_number:`, `require_tag:true submit:true automatic_release:true phased_release:true`. A status lane then polls every `FACTORY_TRAIN_POLL_MIN` (30) minutes until the version is on sale.
   - **Android:** `promote` of the candidate's `version_code:` to production at `rollout:0.2` with `require_tag:true`. The factory then raises it along `FACTORY_TRAIN_PLAY_STEPS` (`0.2,0.5,1`), one step every `FACTORY_TRAIN_PLAY_STEP_H` (24) hours, on a timer that outlives the train. A later train's promote replaces that release on the production track, so the factory stops raising the older one.
   - **Web:** once every store platform in the train has released (Apple on sale, Play promoted), the train promotes the staged deployment to drafto.eu through the Vercel API (`scripts/lib/vercel-release.mjs`), then turns auto-assignment off again. A web-only train promotes at once.

   Every store lane must match the exact allowlist in `assertTrainStoreLane`, which `release-train.mjs` checks and the runner checks again. The rebuild-and-upload lanes (`release:prod:*`, `release:production`) are refused there, and the beta path's `PROD_DENYLIST` now also refuses `release:rollout`, `release:halt` and `release:phased`. There is no crash gate. The operator stops a rollout with `release-train.mjs halt-android` or `pause-apple`. The next tick runs it, and `release-train.sh run-ops` runs it at once, even with the train off.

6. **The factory announces and closes.** When every platform has released, the factory:
   - posts one "Now live" comment per card and support issue, carrying the production `now-live` fingerprints (`ios-store`, `android-store`, `macos-store`, `web`). On a support issue it also carries `<!-- drafto-progress -->`, so the support agent forwards it to the customer;
   - pushes the tags `prod/web@<sha12>`, `prod/ios@<v>+<b>`, `prod/android@<v>+<code>` and `prod/macos@<v>+<b>` at the cut;
   - closes the cards and moves them to **Released**, then closes the Release issue.

   While the train is on, the support agent no longer says "live on drafto.eu now" when a web fix closes (`webShipsOnMerge: false`). Turning the train off doesn't change that by itself. The state file's `webStaged` stays set from the moment the train sees auto-assignment off until `release-train.mjs unstage-web` turns it back on, promotes `main` and confirms it. Until then a merge still doesn't reach drafto.eu, so the support agent keeps the cautious wording.

7. **The factory bumps the versions.**
   - **After a release,** it opens and auto-merges a version-only `chore(release)` PR that raises each released app to its next patch, so TestFlight accepts the next betas.
   - **At the cut,** a train with `feat:` commits touching an app raises that app to its next minor first.

   `release-version.mjs checkBumpDiff` lets the PR change only the `version` field of `apps/mobile/package.json` and `apps/desktop/package.json`. It merges only with green required checks, no open review threads and a clean merge, pinned to the head it checked. Feature PRs no longer bump versions while the train is on.

8. **Off by default.** Everything waits on `FACTORY_TRAIN=1` in the factory's plist. Anything else leaves `--release` as it was (Released, Phase D) and the loop never starts the runner. Turning the train off stops its ticks and nothing more. It doesn't turn Vercel's auto-assignment back on. Where the train has staged web, a merge reaches drafto.eu only after `release-train.mjs unstage-web` (point 6), and until then `webStaged` keeps the support agent's cautious wording. The operator's commands still work with the train off: `release-train.sh run-ops` runs queued halts and phased-release pauses (point 5), and `unstage-web` hands drafto.eu back to Vercel. `FACTORY_TRAIN_DRY_RUN=1` runs the train against the real board, with a **DRY RUN** banner, without building, releasing, promoting, bumping, tagging or moving cards.

State lives in `logs/release-train.json` (`scripts/lib/release-train-state.mjs`), written atomically under its own lock. The operator manual is [dark-factory.md → "Release train"](../features/dark-factory.md#release-train), and setup, knobs and triage are in the [runbook](../operations/factory-runbook.md#release-train).

## Consequences

- **Positive**
  - Production is one deliberate, reviewable step per train, with the exact builds the operator smoke-tested. The tag guard means a pre-merge build can't reach a store.
  - drafto.eu and the stores ship the same commit, and web never runs ahead of the apps that sync with it.
  - **Released** means live, with a "Now live" note per platform on every card and support issue. The support agent stops promising a web fix that isn't live yet.
  - Version bumps are no longer a hand step that a closed App Store Connect train turns into failed betas.
  - Apple's 7-day phased release and Play's 20% → 50% → 100% rollout limit the reach of a bad release.

- **Negative**
  - A merged web fix waits for the train: the quiet period, the candidate builds, App Review and the operator's drag. That is usually a day or more, against minutes before. `promote-web` exists for a web emergency, but only for an approved train.
  - The factory now holds production credentials. It needs a Vercel token with promote and project-update rights (`~/drafto-secrets/vercel-release.env`), and it runs the Apple and Play production lanes. The allowlist, the tag guard and bash-only execution are the containment.
  - Migrations reach prod before approval and must be expand/contract-safe, because the old drafto.eu and the old apps run on the new schema until the train ships, and old app versions run for much longer ([migrations.md](../operations/migrations.md#migrations-and-the-release-train)).
  - With no native crash reporting, a bad Play step is noticed by people, not by the factory.
  - It adds two board columns, two labels, a state file, a bash runner and three node modules to the factory's surface.

- **Neutral**
  - Hobby's one-step rollback is unchanged. The train re-asserts auto-assignment off after every promote and checks it every few minutes, because a promote after a rollback turns it back on.
  - nightly-support's Phase 4 still ships support fixes to the beta channels as before. The candidate lanes are ordinary beta lanes, so their usual TestFlight / Play internal "Now live" hook still runs.

## Alternatives Considered

1. **Production per card.** Rejected by the operator. Every card would need its own version, its own App Review submission and its own phased rollout, and App Review takes one version of an app at a time. A train lets one approval cover everything merged since the last release.
2. **A scheduled train (for example weekly).** Rejected by the operator. A fixed day either ships nothing or holds a finished fix for days. The quiet-period cut ships when `main` settles, and `/cut` ships at once.
3. **Web keeps deploying on merge.** Rejected by the operator. drafto.eu would run code the apps don't have yet, and the support agent's "live now" would be true for web only. Holding web until the stores release keeps every platform on one commit.
4. **A manual release click per store.** Rejected by the operator. Asking for a promote run, a Play rollout raise and a Vercel promote on every train is the hand work the factory is there to remove. The drag on the Release issue is the one approval. Apple automatic release and Play's timed steps do the rest.
5. **Manual version bumps.** Rejected by the operator. A missed bump only shows up after the next release, when TestFlight refuses the next beta of the closed version (#794). And with the train, a feature PR can't know which release it will ship in. The factory knows when a release happened and what it contained, so it bumps.
6. **`git.deploymentEnabled=false` plus deploys from the CLI.** Rejected: more moving parts than toggling auto-assignment. With Git deployments off for `main`, the factory would have to build and upload each production deployment itself (`vercel deploy --prod` from the Mac mini), and keep that build's environment in step with Vercel's. With auto-assignment off, Vercel still builds every `main` commit exactly as before, and the train only chooses which one drafto.eu serves.
