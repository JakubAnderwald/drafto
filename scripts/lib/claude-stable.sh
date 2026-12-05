# shellcheck shell=bash
# Sourced by every launchd entry script that runs claude. It puts the Mac
# mini's stable-path copy of Claude Code first on PATH (ADR-0115).
#
# Why: macOS records the "access files on a removable volume" grant against
# the binary's path. Claude Code's installer puts every release at a new path
# (~/.local/share/claude/versions/<version>), so after each update the first
# unattended claude to touch an external volume raises a new prompt. While it
# waits, every other new access to the volume waits too, and the factory on
# /Volumes/DraftoFactory freezes until someone clicks Allow (59 h, 2-5 Dec 2026).
#
# scripts/claude-stable-sync.sh keeps a copy of the current, Anthropic-signed
# build at one fixed path. The grant for that path is clicked once.
#
# Fail-open: with no copy yet, PATH is left alone and claude resolves to
# ~/.local/bin/claude as before.

CLAUDE_STABLE_DIR="${CLAUDE_STABLE_DIR:-$HOME/.local/share/claude-stable/bin}"

prefer_stable_claude() {
  [[ -x "$CLAUDE_STABLE_DIR/claude" ]] || return 0
  # Replace only the installer's claude. A claude found earlier on PATH was put
  # there on purpose (a test's stub, an operator override) and stays in charge.
  local current
  current=$(command -v claude 2>/dev/null || true)
  [[ -z "$current" || "$current" == "$HOME/.local/bin/claude" || "$current" == "$CLAUDE_STABLE_DIR/claude" ]] || return 0
  # Move the dir to the front, dropping any copy of it further down.
  local rest=":$PATH:"
  rest="${rest//:$CLAUDE_STABLE_DIR:/:}"
  rest="${rest#:}"
  rest="${rest%:}"
  export PATH="$CLAUDE_STABLE_DIR${rest:+:$rest}"
  # The copy is refreshed by claude-stable-sync.sh, never by claude itself:
  # an updater started from an unexpected install path is not something to
  # find out about on an unattended run.
  export DISABLE_AUTOUPDATER=1
}
