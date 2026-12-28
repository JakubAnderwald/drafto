# 0129 — The Tick Watchdog Alerts Sooner When a macOS Dialog Is Up

- **Status**: Accepted. Extends [0108](./0108-factory-tick-watchdog.md).
- **Date**: 2026-12-25
- **Authors**: Jakub Anderwald, with Claude Code

## Context

[ADR-0108](./0108-factory-tick-watchdog.md) calls a tick stuck after 120 minutes, so that a slow but healthy one doesn't alert. The check already knew whether a macOS dialog process had started during the tick, but it looked only after the 120 minutes were up.

On 2026-12-25 the App Store updated Xcode at 15:36. At 15:40 a tick hung on the authorization prompt of `xcodebuild -runFirstLaunch`, and `SecurityAgent` was up from the tick's first minute. The alert came at 17:41, on schedule, two hours after the evidence was there.

The December logs (about 4,900 completed runs per mode) put the longest single run at 41 min for `--plan`, 22 min for `--watch`, 16 min for the browser runner, 7 min for `--implement` and 1.5 min for `--release`, with medians of 4 to 22 s. So 20 minutes alone doesn't prove a hang, but 20 minutes with a new dialog process is strong evidence of one.

## Decision

1. **Two limits.** A tick is stuck when it has run longer than `FACTORY_WATCHDOG_STUCK_MIN` (default 120, unchanged), or longer than `FACTORY_WATCHDOG_DIALOG_STUCK_MIN` (default 20) while a dialog process that started during the tick is running and has been up for at least 5 minutes. What counts as one is unchanged from ADR-0108: the known agents and `tccd`'s children, and only those younger than the tick.
2. **The `ps -ax` snapshot is taken past the shorter limit.** The process tree and the log tail are still built only for a stuck tick.
3. **Everything else in ADR-0108 stands.** One alert per stuck tick, a reminder every 24 h, one "recovered" email when that tick ends, and nothing is ever killed. The one addition: a tick reported on the shorter limit is reported once more (as `tick STILL stuck`) when it passes `FACTORY_WATCHDOG_STUCK_MIN`, because its dialog may have been answered since and the tick be hung on something else. Answering the dialog of a tick that was reported early isn't a recovery until the tick ends.

## Consequences

- **Positive**: A prompt that appears early in a tick reaches the operator about 20 to 30 min into it, instead of 2 h or more.
- **Negative**: A slow but healthy tick during which an unrelated dialog process starts and stays up can alert early, followed by a "recovered" email when it ends.
- **Negative**: A dialog left unanswered for 2 h now sends two emails before the 24 h reminder, not one.
- **Neutral**: A prompt shown by an agent that was already running before the tick still waits for the 120-minute limit.

## Alternatives Considered

- **Lower the single limit to 60 min.** Rejected: the 2026-12-25 alert would still have come more than an hour in, and slow ticks without a dialog would have less room.
- **Alert as soon as a dialog process starts.** Rejected: these agents also start for reasons that need no answer, or for a prompt someone at the screen is answering. The 20 minutes and the dialog's own 5-minute minimum filter most of that out.
