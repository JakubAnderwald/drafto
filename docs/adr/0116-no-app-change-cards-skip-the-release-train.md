# 0116 — Cards With No App Changes Skip the Release Train

- **Status**: Accepted
- **Date**: 2026-12-06
- **Authors**: Jakub Anderwald, with Claude Code

## Context

With the production release train on ([ADR-0109](./0109-production-release-train.md)), every card the factory merges goes to **On Beta** and waits there until a train ships it. A train cuts only when an app changed since its last production release. A train holding only cards that change no app therefore waits for an operator `/cut`, and then for a drag to Approved made after its (empty) candidates are posted.

On 5 Dec 2026 that happened to #960, which changed only `scripts/`. Its PR merged on 2 Dec. The factory updates itself from `main` before every run, so the change was already live on the Mac mini. Even so, Release issue #969 sat in `collecting` and logged "no app changes since the last release; nothing to cut" every few minutes. The operator's drag to Approved during `collecting` counted for nothing, because the train only reads the column once candidates exist.

The approval exists to protect users from a production release. With no app change, no build reaches users, so there is nothing for it to protect.

## Decision

The train decides what an app change is with `trainPlatforms()` in `scripts/lib/release-train-decide.mjs`:

- **Web:** `apps/web/`, `packages/shared/` and `supabase/` (so migrations and `config.toml` keep their gates), plus the root dependency files.
- **Mobile and desktop:** their app directory, `packages/shared/` and the root dependency files.
- **Not an app change:** `scripts/`, `docs/`, `.github/` and `.claude/`.

At merge, `cardScope(files)` judges one PR's changed files more strictly. A card counts as having no app change only when the train's rule finds none **and** every file is in a known no-app place:

- under `scripts/`, `docs/`, `.github/`, `.claude/`, `.husky/` or `support-attachments/`;
- a Markdown file;
- a repo-tooling root file (`.prettierrc`, `.gitignore`, `commitlint.config.ts`, `sonar-project.properties`, `server.json`, …).

Anything else counts as an app change at merge, including root build files the train's rule doesn't look at (`turbo.json`, `.nvmrc`, the root `index.js` and `app.json`). So a card that skips the train is always one the train would also find empty. `release-train.mjs card-scope --files-file -` exposes the check to bash.

1. **At merge, a card with no app changes goes to Released.**
   - With the train on, `--release` classifies the PR's changed files (the `gh pr diff --name-only` list its gates already read) before it merges.
   - A PR with no app change goes straight to **Released** after the merge (`release_train_infra_merged`). It gets "🏭 **Merged + released.** … It changes no app code, so it skips the release train", with no betas and no word of Vercel.
   - The already-merged and out-of-band-merged paths (`release_train_finish_merged`) do the same.
   - The check fails safe. An empty file list, a classifier error or unparseable output counts as an app change, so the card takes the On Beta path as before.
2. **A train with no app changes closes itself.**
   - **No train open:** if every unreleased thing is an On Beta card and no app changed, the factory doesn't open a Release issue just to close it. Each card gets one "✅ **Closed out.** No app changes are waiting for a release…" comment and moves to Released, closed.
   - **Train open in `collecting`** (it adopted an open Release issue): it closes out at once, ahead of the post-release bump wait. It posts "🧹 **No app changes.**", then `finishTrain` gives each card "✅ **Closed out** with release train #N", and the Release issue closes with "✅ **Closed out.**" and moves to Released. That happens whatever column the issue was dragged to.
   - **Train in `ready` with no platforms** (cut by a `/cut` before this change): it closes out the same way, with no drag.
   - **Before closing anything, it reads `main` again.** The decision comes from a read of `main` made before the board's On Beta cards were read. A card merged and moved to On Beta in between would otherwise be closed with its app change unshipped. A card's merge comes before its move, so every card already read is in the second range. If that range has an app change, nothing closes, and the next tick collects it as usual.
   - While a close-out is still finishing, the Release issue body says "closing out", not "releasing".
   - None of these pushes tags, moves `lastProd`, opens a version bump or touches a store or Vercel.
   - In a dry run, each close-out is only logged.

`/drive-issue` is unchanged. Its `trainBlocker` still sends a merged card to On Beta with the train on. When nothing else is unreleased, the train closes that card out on its next tick. Otherwise the card rides the open train.

This amends ADR-0109's first step ("merged cards collect in On Beta") and its cut rule ("an OWNER `/cut` cuts at once"). It doesn't supersede ADR-0109. `/cut` still cuts a train that has app changes without waiting for the quiet period.

## Consequences

- **Positive:** a `scripts/`, docs or CI card is Released at merge instead of waiting for a train it can't be part of.
- **Positive:** Release issues list only work that reaches users. An empty Release issue is never opened, and no approval is asked for when no build would ship.
- **Positive:** the merge never sends past the train a card the train would ship. The merge's check includes the train's rule and is stricter.
- **Negative:** the train's rule still doesn't count root build files such as `turbo.json` or `.nvmrc`, as before this change. A card changing only those goes to On Beta at merge, and then the train closes it out with no release, which is no worse than before, when it waited for a `/cut` that also shipped nothing. Making the train count them is a separate change.
- **Negative:** Released now means two things. For an app card it means live in production. For a card with no app changes it means merged into `main`, which for factory code is also where it runs. Both are the end of the card's road, but "Released" alone no longer proves a store or drafto.eu has the change.
- **Negative:** a card in On Beta whose app change was already shipped by an earlier train closes out with the "no app changes" wording. Its change is live, so the result is right even if the wording undersells it.
- **Neutral:** a card with both app and non-app files goes through the train as before.

## Alternatives Considered

- **Only close empty trains, and leave the merge as it was** (part 2 alone). Every infra card would still pass through On Beta, and a Release issue would be opened for it and closed again within a tick. That adds noise and notifications for nothing.
- **Only skip On Beta at merge** (part 1 alone). This leaves cards that reach On Beta another way stuck behind `/cut`: cards moved by `/drive-issue` or by hand, and cards merged before this change, such as #960.
- **Rely on the `parity:infra-only` label or the issue form's "None" box.** Labels and boxes describe intent, not the diff, and many infra cards were filed without them. Classifying the PR's actual files matches what the train would ship.
- **Keep `/cut` plus the approval for empty trains.** This is the status quo: a human gate with nothing behind it, which held #960 for days.
