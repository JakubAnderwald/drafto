# 0124 — The Stable Claude Copy Is a Whole App Bundle

- **Status**: Accepted
- **Date**: 2026-12-22
- **Authors**: Jakub Anderwald, with Claude Code

## Context

Unattended jobs on the Mac mini run Claude Code from a signature-checked copy that `scripts/claude-stable-sync.sh` maintains ([ADR-0115](./0115-unattended-claude-stable-path.md)). That decision assumed two things about a release: it is a single executable, and macOS keeps its removable-volume grant per path.

Since 2.1.347 (installed here on 14 Dec 2026) both are different:

- **A release is an app bundle.** The installer writes `~/.local/share/claude/versions/bundles/<id>/claude.app`, and `versions/<version>` is a symlink to `claude.app/Contents/MacOS/claude`. The signature seals `Info.plist` and the bundle's resources, so the executable verifies inside the bundle and fails anywhere else. The sync copied only the executable, so it refused its own copy every 5 minutes from 14 to 22 Dec, and unattended jobs stayed on 2.1.346.
- **macOS identifies a bundled build by its bundle ID.** On 22 Dec we asked `TCCAccessPreflight`, which never prompts, from a child of each build under its own launchd job:

| Build                                        | Subject in the tccd log                  | Removable volumes |
| -------------------------------------------- | ---------------------------------------- | ----------------- |
| Stable copy, bare 2.1.346                    | not captured; a bare build's is its path | granted           |
| 2.1.355 bundle, installed 10 minutes earlier | `com.anthropic.claude-code`              | granted           |
| Bare 2.1.346 at a new path                   | that path                                | would prompt      |

ADR-0115 left open whether a path grant survives replacing the file. It did: the 12 Dec sync replaced the copy, no freeze followed, and the preflight still reads "granted".

## Decision

1. **Copy the whole `claude.app`.** When the installer's claude resolves into an app bundle, the sync copies the bundle to `~/.local/share/claude-stable/bundles/<timestamp>.<pid>/claude.app`, verifies the copy against ADR-0115's fixed requirement, and atomically points the symlink `~/.local/share/claude-stable/bin/claude` at its executable. Every job keeps using the same path.
2. **"Already current" compares the whole bundle**, so a copy with any changed file is replaced.
3. **A superseded copy stays for seven days**, counted from when it was superseded, because an unattended claude may still be running from it, and a waiting prompt has held one for 59 h. Every sync run removes the expired ones first, also when there is nothing to copy.
4. **A bare executable is still copied to `bin/claude` itself**, since its grant is kept per path.

## Consequences

- **Positive**: Unattended jobs follow Claude Code updates again, with no new prompt.
- **Positive**: The grant no longer depends on the path for bundled builds, so an interactive session started inside `/Volumes/…` doesn't prompt after an update either.
- **Negative**: Each retained copy takes about 325 MB on the internal disk, so a week with five releases holds about 2 GB.
- **Neutral**: The sync still reports a refusal only in its log and exit status. Nothing alerts on it.

## Alternatives Considered

- **Drop the stable copy and run the installer's build.** Bundled builds no longer need a fixed path for the grant. Rejected for now: the copy also ensures that only an Anthropic-signed build runs unattended and that a run's build isn't removed under it by the installer, and a return to bare executables would bring the prompts back.
- **One fixed `claude.app`, replaced in place.** A directory can't be replaced by a single rename, so there would be a moment without a claude, and a running claude's bundle would change under it.
- **Accept the bare executable without a passing signature check.** Rejected: it would drop the guarantee that only Anthropic's build lands first on the factory's PATH.
