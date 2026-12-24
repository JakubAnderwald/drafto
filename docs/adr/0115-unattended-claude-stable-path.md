# 0115 — Unattended Jobs Run Claude Code From One Stable, Signature-Checked Path

- **Status**: Accepted. Extended by [0124](./0124-stable-claude-copy-is-a-whole-app-bundle.md): an app-bundle build is copied whole, and macOS keeps its grant per bundle ID.
- **Date**: 2026-12-05
- **Authors**: Jakub Anderwald, with Claude Code

## Context

The factory lives on the external volume `/Volumes/DraftoFactory` ([ADR-0060](./0060-dedicated-factory-build-volume.md)). macOS guards files on external volumes with a TCC permission, `kTCCServiceSystemPolicyRemovableVolumes`. The first time a program touches such a volume, macOS shows a prompt: "„<name>" wants access to files on a removable volume" (Polish: "chce uzyskać dostęp do plików na woluminie wymiennym").

Three incidents in nine days followed the same pattern. On 5 Dec the prompt named "2.1.337", and the tccd log showed why:

- **The grant is kept per binary path.** The log line was `identifier_type=Path, identifier=/Users/jakub/.local/share/claude/versions/2.1.337`. It doesn't follow the signing identity, even though every Claude Code build carries the same designated requirement (identifier `com.anthropic.claude-code`, team `Q6L2SF6YDW`).
- **Claude Code installs every release at a new path.** Its native installer writes `~/.local/share/claude/versions/<version>` and points `~/.local/bin/claude` at it. Releases land several times a week, and the Claude desktop app and interactive sessions install them on their own. Every update is therefore a new, ungranted path.
- **The prompt comes from an unattended claude.** The first claude to touch an external volume after an update raises it, if macOS counts that claude as its own responsible process. Here it was the Useme scan, a launchd job (`pl.anderwald.useme-skan`, `claude -p --chrome` every 2 h).
  - It touches a removable volume within about a second of starting, from `~/code/useme`, before any tool runs.
  - Its pid was the one tccd prompted for: 90640 on 2 Dec, and a run that started at 10:00:05 on 5 Dec, prompted at 10:00:06 and ended at 10:19:45, 38 s after the 10:19:07 grant.
  - Its runs on 27 Nov 08:00 and 1 Dec 08:00 hung the same way. A claude launched the way the factory launches it, from launchd with a stable path, didn't prompt in our test, so the factory is a bystander rather than the cause.
- **A waiting prompt freezes the whole volume.** `sandboxd` asks `tccd` and waits for the answer, and every new access to the volume waits too:
  - the factory loop, stuck after `self-update`
  - the watchdog's own node check, killed every 15 min
  - bash reading `factory-watchdog.sh` (`Interrupted system call`)
  - the nightly support run
- **Damage so far:**
  - 27–28 Nov: 34 h, the incident that produced [ADR-0108](./0108-factory-tick-watchdog.md)
  - 1 Dec: 18 h
  - 2–5 Dec: 59 h
  - 5 Dec: 19 min
- **The watchdog couldn't help.** [ADR-0108](./0108-factory-tick-watchdog.md)'s watchdog emails from node, and node was frozen too. For 59 h it logged "node check did not finish in 240s" every 15 min and sent nothing.

## Decision

1. **One stable copy for every unattended job on the Mac mini.**
   - `scripts/claude-stable-sync.sh` keeps a copy of the installer's current build at `~/.local/share/claude-stable/bin/claude`. launchd job `eu.drafto.claude-stable-sync` runs it every 5 min from the primary checkout on the internal disk.
   - It copies only a binary that `codesign --verify --strict -R` accepts against a fixed requirement: identifier `com.anthropic.claude-code`, `anchor apple generic` and Developer ID team `Q6L2SF6YDW`. It never checks against the requirement the binary declares about itself, since a forged binary could write one that it meets (`… or cdhash H"<its own>"`). It checks the source on every run (about 1 s), before the "already current" shortcut, so a copy is never kept just because it equals an unverified binary. Anything else is refused and the current copy kept.
   - It replaces the file atomically (copy to a temp name, verify, rename), so a claude already running keeps its inode.
   - The grant for that one path is clicked once. It is expected to survive replacement of the file: TCC checks a path grant against the code requirement it stored at grant time, and every Anthropic build meets that requirement. A Homebrew `node` re-prompts after every upgrade because it is ad-hoc signed, so its requirement is a cdhash. This expectation is unconfirmed until the first Claude Code update after rollout passes with no prompt (see Consequences).
2. **Unattended jobs run that copy.** `scripts/lib/claude-stable.sh` (`prefer_stable_claude`) puts the stable dir first on PATH and sets `DISABLE_AUTOUPDATER=1`, so only the sync job changes the copy. Every drafto launchd entry script that runs claude sources it right after its own PATH line: `factory-agent-loop.sh`, `factory-agent.sh`, `support-agent.sh` and `nightly-support.sh`. The helper:
   - **fails open:** with no copy, PATH is unchanged
   - **never shadows a claude found earlier on PATH**, such as a test stub
   - **covers jobs outside this repo through their own plist's PATH**, the Useme scan included
3. **The watchdog alerts when node can't.**
   - The plist runs `scripts/factory-watchdog.sh` from the primary checkout, gates on the mount table rather than reading the volume, and points `FACTORY_WATCHDOG_FACTORY_ROOT` at the factory checkout.
   - Inside the wrapper, every access to the volume runs in a child with a time limit, so a frozen volume can't hold the run or the self-lock that later runs check: the log directory, the node check and the timeout's log line.
   - After the second node-check timeout in a row (two runs, about 15–30 min into a freeze), the wrapper emails once per incident through the primary checkout's `zoho-cli.mjs`. Node on the internal disk kept working throughout the freeze: the support agent ran the whole time.
   - A "recovered" email follows when a check finishes again. If that send fails, it stays pending on its own marker, so it never holds back the alert for a later freeze.
   - The streak and the "already alerted" marker live on the internal disk.

## Consequences

- **Positive**: A Claude Code update no longer raises a prompt from an unattended job, so it no longer freezes the factory volume until someone is at the screen.
- **Positive**: A freeze from any other prompt reaches the operator within about half an hour instead of never.
- **Positive**: Only a binary signed by Anthropic can land first on the factory's PATH this way.
- **Negative**: Unattended jobs run the build from up to 5 min ago, and only once an interactive session or the desktop app has installed it, since their own auto-updater is off.
- **Negative**: Two more pieces of Mac mini config live outside the repo: the sync job's plist and the Useme plist's PATH. The runbook carries both.
- **Negative**: The grant for the stable path still needs one click on the Mac mini, and the whole scheme rests on TCC honouring the stored code requirement across file replacement. The first Claude Code update after rollout proves it. If it re-prompts, the watchdog email now says so within about half an hour.
- **Neutral**: An interactive session started inside `/Volumes/…` still runs the versioned path and can still prompt after an update. Someone is at the screen then, but the factory waits until they answer.

## Alternatives Considered

- **Move the factory back to the internal disk.** Rejected: it reverses [ADR-0060](./0060-dedicated-factory-build-volume.md) (disk space), and the external `Zewnętrzny` volume still holds other data.
- **Grant Full Disk Access instead.** It is kept per path too, so it has the same problem.
- **A PPPC configuration profile that pre-grants the permission.** Needs MDM, which the Mac mini doesn't have. A user-installed profile can't grant TCC services.
- **Pin a Claude Code version and update by hand weekly with a click.** Workable, but it needs a person every week and leaves the factory behind on fixes. It remains the fallback if TCC turns out not to honour the stored requirement.
- **Only alert.** The email alone still leaves the factory frozen until someone is at the screen, after every release.
