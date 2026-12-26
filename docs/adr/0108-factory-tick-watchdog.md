# 0108 — A Separate Watchdog Alerts on a Stuck Factory Tick, and Never Kills It

- **Status**: Accepted. Extended by [0115](./0115-unattended-claude-stable-path.md): the wrapper runs from the internal disk and emails on its own when the node check keeps timing out. Extended by [0129](./0129-watchdog-alerts-sooner-on-a-dialog.md): a tick with a dialog up is reported after 20 min, not 120.
- **Date**: 2026-11-28
- **Authors**: Jakub Anderwald, with Claude Code

## Context

The launchd job `eu.drafto.factory` runs `scripts/factory-agent-loop.sh` every 300 s. The loop takes the mkdir lock `/tmp/drafto-factory-agent.lock` and writes its pid into it. A later invocation that finds the lock held by a live pid exits 0, and launchd doesn't start a new instance of the job at all while one is still running. That is what keeps two ticks from racing, and it also means a tick that never ends stops the factory without a sound.

On 2026-11-27 at 01:06 a tick logged `self-update: synced` and then nothing: no `--release run started`, no other mode, for 34 hours. It was blocked on a macOS approval/permission dialog. The operator unlocked the Mac mini, clicked the dialog, and the tick carried on 19 seconds later. Nothing alerted during those 34 hours. The toolchain health check ([its runbook section](../operations/factory-runbook.md#automatic-toolchain-pause-self-healing)) runs inside the tick, so it was stuck with it. Two similar hangs, on 2026-11-16 and 2026-11-25, were found by hand and killed (`rc=143` from `toolchain-health`).

Three facts shape the fix:

- No check inside the loop can run while the loop is stuck. launchd won't start a second instance, and the loop's lock would turn one away anyway.
- The hang is a dialog waiting for a person. Killing the tick doesn't fix the cause, and it could dismiss the dialog, so the next tick would hit the same prompt with no record of what it was. The fix is someone at the screen.
- The logs said what had already happened, not what the tick was waiting on. The last line was the self-update, which had finished.

## Decision

1. **A separate launchd job watches the loop's lock.** `eu.drafto.factory-watchdog` runs `scripts/factory-watchdog.sh` every 600 s, behind the same "volume mounted" gate as `eu.drafto.factory`. The wrapper takes its own lock, `/tmp/drafto-factory-watchdog.lock`, with the loop's stale-pid reaping, and runs `node scripts/lib/tick-watchdog.mjs check`.
2. **Stuck means the lock's pid is alive and has run longer than `FACTORY_WATCHDOG_STUCK_MIN` minutes (default 120).** The check reads `<lock>/pid` and asks `ps -o etime= -p <pid>` for the elapsed time. A pid ps doesn't list is dead; a `ps` that fails or times out changes nothing that run. A normal tick takes minutes, so two hours leaves room for a slow one (several capped Claude calls and installs in one tick) without letting a real hang go unreported for long.
3. **The alert says what the tick is waiting on.** The email (via `zoho-cli.mjs send`, through toolchain-health's `sendEmail`) has the subject `[drafto factory] tick stuck: <stage or blocker>` and gives:
   - how long the tick has held the lock,
   - the stage: the loop now writes `<stage> <epoch>` to `<lock>/stage` before self-update, before the health check and before each mode. The write can never fail the tick, and the file goes away with the lock,
   - the tick's process tree from one `ps -ax` snapshot, with the probable blocker marked: the deepest descendant, the oldest on a tie. Commands are truncated to 200 characters and redacted: anything after a secret-bearing flag, env assignment or header is dropped, then verify-guard's `redactForLog` runs,
   - whether a macOS dialog process started while the tick was running: `UserNotificationCenter`, `SecurityAgent`, `CoreServicesUIAgent`, `universalAccessAuthWarn`, or a child of `tccd`. Only processes younger than the tick (both ages from the same `ps` snapshot) count. These agents stay up for days after any prompt, so counting every one that runs would put "yes" in every alert. Older ones are listed as "not counted",
   - the last 5 timestamped lines of the launchd stdout log,
   - the hint "Unlock the Mac mini and answer the dialog on screen; the tick carries on by itself. The watchdog never kills it."
4. **One email per stuck tick, a reminder every 24 h, one "recovered" email.** The signature is the pid plus the lock's start time (the pid file's mtime), so a reused pid counts as a new tick. As in toolchain-health, an email is recorded only after it was sent, so a failed send is retried on the next run, the recovery email included.
5. **Alert only. The watchdog never kills or signals the tick, or any other process it didn't start.** It checks liveness with `ps`, not `kill -0`. The node check's only spawns are `ps` and `zoho-cli`, each capped by spawnSync's timeout. The wrapper's one `kill` targets its own node child after 240 s, because node itself may be what a dialog is blocking, and it then writes a bash-only line to the watchdog log. 240 s is above the check's worst case while every spawn stays within its cap (two `ps` calls at 20 s, two emails at 60 s: 160 s), so the kill never cuts a working run short in the middle of a send.
6. **Its own state file, saved after every email.** The incident lives in `logs/factory/tick-watchdog.json` (mode 600, written to a temp file and renamed), never in `logs/factory-state.json`. The watchdog runs outside the loop's mutex, and `factory-state.json`'s writers must be serialized by it. The state is saved after `decide()` and again after each email that went out, so a run killed between two sends doesn't send the first one again. When the file can't be written (a full factory volume), the save goes to a fallback on the internal disk, beside the launchd logs, and the next run loads whichever copy is newer.
7. **Every captured tree is logged.** Each stuck run appends a timestamped tree to `logs/factory/tick-watchdog.log` (mode 600, rotated at 5 MB), so the next incident names the dialog's owner even if no email gets out.
8. **`toolchain-health.mjs` times probes out with SIGKILL.** spawnSync's `timeout` sends one signal and never escalates. With the default SIGTERM, a probe that ignored it held the check, and the tick, for as long as it hung. `runProbes` and `runCmd` now pass `killSignal: "SIGKILL"`.

## Consequences

- **Positive**: A stuck tick reaches the operator's inbox within about 2 h 10 min, with the stage, the blocking process and whether a dialog is up, instead of being found days later.
- **Positive**: Nothing the watchdog does can make the incident worse. It never touches the tick, and it shares no state file or lock with the loop.
- **Positive**: The tree log gives the next incident's dialog owner, which the Nov 16, 25 and 27 incidents never recorded.
- **Negative**: One more launchd job to install, and its plist isn't in the repo, like the others. The runbook carries the template.
- **Negative**: The watchdog can't fix anything. A stuck tick still waits for a person at the screen, however long that takes.
- **Negative**: The dialog check is a list of process names, and it counts only processes that started during the tick. A prompt from an agent not on the list, or one shown by an agent that was already running, reads as "no known dialog process started during the tick". The older agents are still listed, and the tree and the blocker are then the evidence.
- **Neutral**: A tick that is legitimately slow for more than two hours also alerts. Raise `FACTORY_WATCHDOG_STUCK_MIN` in the watchdog's plist if that becomes normal.

## Alternatives Considered

- **Kill the tick after N hours.** Rejected by the operator. Killing could dismiss the dialog the tick waits on, and the next tick would block on the same prompt with nothing learned. The cause needs a person at the screen, so the watchdog tells one.
- **Check inside the loop.** Impossible: while a tick runs, launchd doesn't start a second instance of `eu.drafto.factory`, and the loop's lock turns away any other invocation.
- **Piggyback on the support agent's launchd job** (`eu.drafto.support-agent`, every 5 min). Rejected on SRP: the support pipeline would gain a reason to change that has nothing to do with support mail, and a hang in either would hide the other. A separate job also gets its own kill switch.
- **Store the incident in `factory-state.json`.** Rejected: the watchdog runs outside the loop's mutex, so its writes could race the tick's load → mutate → save and lose either side's change.
