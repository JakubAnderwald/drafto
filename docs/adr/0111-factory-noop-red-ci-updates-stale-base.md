# 0111 — A No-op Red on a Stale PR Gets Main Merged In; a New Failing Step Gets a New Fix Pass

- **Status**: Accepted
- **Date**: 2026-11-30
- **Authors**: Jakub Anderwald

## Context

[ADR-0102](./0102-factory-reruns-red-ci-after-noop-pass.md) stopped `--watch` from asking Claude again about red CI a `noop` fix pass had already looked at. It records `ciNoop = "<head sha>:<failing check names>"`, re-runs those checks in bash under the `ciRerun` budget, and parks the card in **Blocked** once the re-runs are spent.

Card #899 (PR #915) was parked that way on 2026-11-30 with a diff that was fine. Two gaps combined:

1. **A behind PR is never brought up to date while its CI is red.** The behind-main gate ([ADR-0070](./0070-factory-in-test-frees-slot-and-updates-behind-prs.md)) is the last check before a promotion, so it runs only once CI is green. PR #915 was 32 commits behind `main`. SonarCloud flagged two un-`void`ed promises in `notebooks-sidebar.tsx`, on lines the PR never touched. `main` had since fixed both (#929), so SonarCloud's new-code comparison against today's `main` counted the PR's stale copies as changes. A re-run can't clear that kind of red: a re-run of a `pull_request` workflow tests the same merge ref it tested the first time.
2. **The record can't tell one red from another on the same check.** The `noop` pass looked at SonarCloud failing because the scanner crashed (`Run SonarSource/sonarqube-scan-action@v6`, "Illegal base64 character 2d"), and rightly found nothing to change. The bash re-runs then failed in a different step (`Run SonarSource/sonarqube-quality-gate-action@v1`), on the real quality-gate verdict above. The record held only the check's name, so the new red matched, no Claude pass ever saw it, and the card went to Blocked.

## Decision

1. **Merge main in before re-running a no-op red.** In `recover_noop_red_ci`, before `rerun_infra_failures`, the factory checks `pr_behind_main`. A PR that is behind gets `update_behind_pr`, the behind-main gate's update, now its own function shared by both callers:
   - It spends the same `FACTORY_MAX_BRANCH_UPDATES` budget, but the no-op path always leaves one update unspent for the update before In Test. A busy `main` can't use the whole budget on red CI and then send the card to In Test behind it, which is what ADR-0070 exists to prevent. Like the gate, it fails closed when the budget can't be read or written, won't update past commits the worktree holds and the PR lacks, and uses GitHub's update-branch with `expected_head_sha` (a merge commit, never a rebase).
   - It records `branchUpdatedFrom`, so `carry_across_branch_update` moves the head's code review and CodeRabbit coverage onto the merge commit. A head that already has an update recorded from it isn't updated again while the live head has moved: the PR view can lag behind the merge, and a second try would spend budget on an update-branch GitHub refuses. If the live head is still that head, GitHub accepted the update and never landed it, so the factory tries again, under the same budget, rather than wait forever. The wait on a moved head comes before the budget check, so a spent budget never re-runs or promotes the head an update already replaced. The retry comes after it, so a card whose budget is spent and whose head didn't move goes on as it stands, as before. A live head that can't be read proves neither. With budget left, the update is tried again, and `expected_head_sha` makes GitHub refuse it if the head did move. With the budget spent, nothing else would check, so the card waits until the head can be read.
   - Before it records the next update, it carries the coverage onto the head it is updating (`carry_across_branch_update`, which accepts only GitHub's own merge commit). A red merge head updated again would otherwise lose the review coverage the first merge carried, because `branchUpdatedFrom` is overwritten.
   - After an update, or a refusal that resolves on a later tick (the head moved, a conflict pending), the tick ends there. The new head re-arms `ciNoop` and `ciRerun`, which are both keyed by head SHA, and CI runs on the merged code. If that is still red, it goes to the fix loop as a new red.
   - When the PR is up to date, the compare fails, the budget is spent or the update can't go ahead, it re-runs and parks as before.
   - The migration renumber gate ([ADR-0077](./0077-factory-renumbers-migrations-mechanically.md)) still runs first.
2. **Record the step each check stopped in.** `ciNoop` entries become `<check name><TAB><step>` for a GitHub Actions job, where the step is the first one that neither succeeded nor was skipped (`job_stopped_step`, which `classify_failing_required` now uses too). `ci_noop_repeat` counts two entries as the same red when the names match and the steps match. A missing step on either side matches on the name alone. Four cases have no step: a check with no Actions job, a job no runner picked up (`never`, since its re-run will stop in a real step and that isn't a new red), a job GitHub answers 404 for (`gone`: its run was deleted, and no later tick could read it either), and records written before this ADR. `gone` is for the no-op record only: `classify_failing_required` still answers `unknown` for a deleted job, so `--release` leaves an Approved card where it is. A flaky test fails in the same step every time, so its re-runs still match, and ADR-0102's subset rule is unchanged. In the record itself, a job no runner took or one that was deleted keeps its job id like an unread job: the no-op pass never saw that check fail in a step, so a later failure in a known step gets a fix pass instead of matching on the name. A failed compare on a head an update was already accepted from waits for a later tick, rather than re-run or park the head the merge may have replaced.
   - A job that can't be read this tick, for a check the record holds a step for, makes `ci_noop_repeat` exit 2, and `--watch` skips the card until the next tick. A name match could park a new red in Blocked without anyone seeing it, which is the gap this ADR closes, and a fix pass would be spent on a GitHub hiccup.
   - A job that couldn't be read when the record was written is stored as `<check name><TAB><TAB><job id>`, never as a bare name, which would match whatever failed next. The id has a field of its own, so a step whose name looks like a marker can't be taken for one. `ci_noop_repeat` reads it again. If it can now be read, it compares by step. If it still can't, it matches only the same unread job: a step seen now is no match, because what the pass saw can't be known, and another unreadable job is exit 2.
   - `ci_noop_repeat` reads the record before it looks anything up, so a red card with no record, or a record for another head, costs no job lookups.

## Consequences

- **Positive**:
  - A red caused by a stale base clears itself: one branch update instead of two useless re-runs and a Blocked card.
  - A re-run that fails for a different reason gets a Claude pass instead of being taken for the red the agent already judged.
  - The behind-main update lives in one function with one set of rules, whichever path calls it.
- **Negative**:
  - Each tick on a red card that has a record for its head makes one extra `gh api` call per failing Actions check, to read the step it stopped in.
  - A branch update on a no-op red spends one of the In Review stint's `FACTORY_MAX_BRANCH_UPDATES`.
  - Each update moves the PR to a new head, which re-arms ADR-0102's record. A red the update doesn't fix, on a PR that keeps falling behind a busy `main`, costs one more Claude fix pass per update before it reaches the re-runs and Blocked. That is at most `FACTORY_MAX_BRANCH_UPDATES - 1` extra passes (2 by default), each spending an attempt.
  - A check whose failing step changes from run to run (a flaky setup step, for example) gets an extra fix pass. The pass ends `noop`, the attempt budget still bounds it, and the next record holds the new step.
- **Neutral**:
  - A card that is red for a reason a branch update doesn't fix gets one more CI run before the re-runs, and is parked in Blocked as before.

## Alternatives Considered

- **Update every behind PR as soon as CI is red, before the first fix pass.** That would spend a CI run and a branch update on every red, including the common one the fix agent repairs in one pass, and would change what the agent is asked to fix while it works. A `noop` pass is the signal that the code isn't the problem, so the update waits for it.
- **Key `ciNoop` on the workflow run attempt.** Every re-run has a new attempt number, so every re-run would look new and bring back the Claude pass per tick that ADR-0102 removed.
- **Key it on the failure's log text or annotations.** These vary between runs of the same flaky test (timings, ids), so a repeat would rarely match. The step name is stable for a flaky test and changes when the failure is somewhere else.
- **Teach the fix agent to merge `main` itself on a stale-base red.** The agent can't reliably tell a stale-base red from its own diff, and update-branch from bash is cheaper, needs no worktree, and keeps the same budget and guards as the behind-main gate.
