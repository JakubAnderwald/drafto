# 0113 — The Device Lane Holds a Testing Card Until Its Run Ends

- **Status**: Accepted
- **Date**: 2026-12-01
- **Authors**: Jakub Anderwald (with Claude Code)
- **Supersedes**: [0106](./0106-factory-device-lane.md) decision 6 ("A run doesn't hold the card")

## Context

[ADR-0106](./0106-factory-device-lane.md) decision 6 let the device lane hold a Testing card only `FACTORY_VERIFY_DEVICE_WAIT_MIN` (default 30) from the start of its round, and never past `FACTORY_VERIFY_HOLD_MAX_MIN` (default 60). After that, `verify-decide.mjs` counted a pending device lane as done (`ASYNC_LANES`, `asyncWaitExpired`). The card moved to In Test with device rows reading "running — results follow in a separate comment". `verify_device_intest_work` then started or continued the run from In Test, and its results arrived as a follow-up comment.

A device run takes 45–90 minutes, and it starts only once the pre-merge betas have built (20–40 minutes), because betas come first. So on almost every mobile card the 30-minute wait ran out before the run had even started. #488 entered Testing at 00:47:17 and was promoted at 01:18:39 with both device rows `running`, and the emulator was still going after the card reached In Test. A person was asked to test while the factory was still testing, and the Testing scenario comment said the card would move "with a verification report when that's done".

Carrying a run into In Test also needed machinery of its own: the In Test device pass, `verifyPromotedSha` to tie it to the promoted head, a `skipped:lane-off` / `skipped:not-built` record at round start so switching the lane on didn't start runs for cards already past Testing, and rules for when a follow-up comment or the report carried the results.

## Decision

1. **A pending device lane holds the card.** `verify-decide.mjs` keeps a card in Testing while its device lane is pending: `none`, `running` (scenario session and final pass included), `deferred:*`, `retry:*` or a state it doesn't know. `ASYNC_LANES`, `asyncWaitExpired` and `deviceWaitMin` are gone.
2. **A device ceiling.** A new `FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN`, default 300 (5 hours), from the start of the round. It covers a beta build, a wait behind another card's run and a full run (`FACTORY_DEVICE_RUN_MAX_MIN`, 150). The ceiling is the larger of it and `FACTORY_VERIFY_HOLD_MAX_MIN`. A setting that isn't a positive whole number is replaced with the default, 300, and the settings check prints a WARNING, as for the other caps. `verify-decide.mjs` itself falls back to `FACTORY_VERIFY_HOLD_MAX_MIN` when the value it gets isn't a number, so a broken hand-off promotes early rather than late. The card's cap is the ceiling while the device lane is pending and has been worked (any pending state but `none`). Otherwise it's `FACTORY_VERIFY_HOLD_MAX_MIN` as before, so a card the lane doesn't apply to (`skipped:not-applicable`, `skipped:lane-off`, `skipped:not-built`) keeps the 60-minute cap. Switching the lane off mid-round (`FACTORY_VERIFY_DEVICE=0`, or `device` left out of `FACTORY_VERIFY_LANES`) turns a `deferred:*` or `retry:*` record into `skipped:lane-off`, because nothing would work it any more. A run already going still holds the card until it ends.
3. **The other lanes keep their 60 minutes.** Past `FACTORY_VERIFY_HOLD_MAX_MIN`, while the device lane still holds the card, a shell or browser lane that's still pending is released. The `work-lanes` action lists it in a `released` field, and so do the `ci-pending` and `threads-unknown` waits a held card can sit in, with the state a hold-cap promotion would have given it (`skipped:<why>` for `deferred:<why>`, `skipped:after-<why>` for `retry:<why>`, `skipped:hold-cap` otherwise), and the factory stops it and records that.
4. **At the ceiling the run is stopped.** The card is promoted with `hold-cap`, which is now a stopping reason, like feedback and a hand-back. The device lane reads `skipped:hold-cap` for `running`, `skipped:<why>` for `deferred:<why>` and `skipped:after-<why>` for `retry:<why>`. A device lane still at `none` doesn't hold the card, so only the 60-minute cap can promote it, and it reads `skipped:not-started`. No promotion reports a lane as `running`.
5. **The report carries the run.** The verification report's Android and iOS rows hold the run's final rows and the scenario's final-pass rows. The device screenshots are published after the report's secret scan (`evidence_upload --no-compile device`) and the report is rendered again with them (`--device-images`), under the provenance rules of ADR-0106 decision 8 and [ADR-0096](./0096-factory-test-run-screenshots-on-github.md). No follow-up comment is posted for a run the report covers.
6. **Removed:** `verify_device_intest_work` and its call sites, `verifyPromotedSha`, and `verify_begin_round`'s `skipped:lane-off` / `skipped:not-built` device record. The `factory-device-run` label (ADR-0106 decision 7) is unchanged. It's now the only way a run happens for an In Test card, and that run still ends with the follow-up comment (`verify_device_ondemand_work`, `device_post_followup`).
7. **`FACTORY_VERIFY_DEVICE_WAIT_MIN` is a deprecated no-op.** When it's set, the settings check prints one WARNING line.
8. **The Testing scenario comment says so.** It says the card moves to In Test only after the emulator and simulator runs finish, about 1–2 hours for a mobile change, because the betas build first, or once the device ceiling is reached, where the factory stops them.

The rest of ADR-0106 decision 6 stands: betas come first, and a hand-back, feedback, verification switched off or a moved head stops the run as before. A moved head starts a new round, whose run holds the card again. macOS stays manual and holds nothing ([ADR-0043](./0043-automated-macos-in-test-scenarios.md)).

## Consequences

- **Positive**:
  - A person picks up a mobile card with the device results already in its one report, and the Testing scenario comment is true.
  - The In Test device pass, a state field and a round-start record are gone. Runs in In Test are on-demand only.
- **Negative**:
  - A mobile card stays in Testing for 1–2 hours, and up to 5. Testing holds a worktree slot ([ADR-0070](./0070-factory-in-test-frees-slot-and-updates-behind-prs.md)), so another card may wait for one.
  - A run cut off at the ceiling is lost rather than carried on. The operator adds `factory-device-run` in In Test to get one.
  - **Rollout:** a card already in In Test when this ships, whose device lane was `deferred:*`, `retry:*` or had no record, never gets its run, because the In Test pass is gone. The operator adds `factory-device-run` to it. A run already going (#488) finishes and posts its follow-up as before.
- **Neutral**:
  - The shell and browser lanes keep the 60-minute rule, and a card the device lane doesn't apply to is promoted as before.
  - The human gates are unchanged. The report is still evidence, never a gate.

## Alternatives Considered

- **One card-wide 300-minute cap.** Raising `FACTORY_VERIFY_HOLD_MAX_MIN` for mobile cards would let a shell or browser lane stuck in `deferred:*` (memory pressure, another card's run) hold a mobile card for hours after its device run was done. Only the device lane gets the long ceiling.
- **Keep the async wait with a longer default.** The wait counts from the round's start, while the run's start depends on the betas and on other cards' runs. Any fixed wait either still promotes cards mid-run, or is as long as the ceiling anyway. It would also keep the carry-over machinery and the "results follow" path.
