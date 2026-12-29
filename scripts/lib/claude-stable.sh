# shellcheck shell=bash
# Sourced by every launchd entry script that runs claude. It puts the Mac
# mini's stable-path copy of Claude Code first on PATH (ADR-0115).
#
# Why: a claude without macOS's "access files on a removable volume" grant
# raises a prompt when it touches an external volume. While that waits, every
# other new access to the volume waits too, and the factory on
# /Volumes/DraftoFactory freezes until someone clicks Allow (59 h, 2-5 Dec 2026).
# The grant is kept per bundle ID for an app-bundle build, and per path for a
# bare executable (ADR-0124).
#
# scripts/claude-stable-sync.sh keeps the current, Anthropic-signed build
# behind one fixed path, so the grant is clicked once for either kind.
#
# Fail-open: with no copy yet, PATH is left alone and claude resolves to
# ~/.local/bin/claude as before.

CLAUDE_STABLE_DIR="${CLAUDE_STABLE_DIR:-$HOME/.local/share/claude-stable/bin}"

# <file>'s path with its directory resolved (pwd -P), so "/a/b//claude", a
# symlinked HOME or a trailing slash on a PATH entry compare equal. Empty when
# the directory doesn't exist.
_claude_stable_canon() {
  local d
  d=$(cd "$(dirname "$1")" 2>/dev/null && pwd -P) || return 0
  printf '%s/%s' "$d" "$(basename "$1")"
}

prefer_stable_claude() {
  [[ -x "$CLAUDE_STABLE_DIR/claude" ]] || return 0
  # Replace only the installer's claude. A claude found earlier on PATH was put
  # there on purpose (a test's stub, an operator override) and stays in charge.
  local current canon
  current=$(command -v claude 2>/dev/null || true)
  if [[ -n "$current" ]]; then
    canon=$(_claude_stable_canon "$current")
    [[ "$canon" == "$(_claude_stable_canon "$HOME/.local/bin/claude")" ||
      "$canon" == "$(_claude_stable_canon "$CLAUDE_STABLE_DIR/claude")" ]] || return 0
  fi
  # Move the dir to the front, dropping any copy of it further down.
  local rest=":$PATH:"
  # Quoted, so the dir is matched literally, never as a glob pattern.
  rest="${rest//":$CLAUDE_STABLE_DIR:"/:}"
  rest="${rest#:}"
  rest="${rest%:}"
  export PATH="$CLAUDE_STABLE_DIR${rest:+:$rest}"
  # The copy is refreshed by claude-stable-sync.sh, never by claude itself:
  # an updater started from an unexpected install path is not something to
  # find out about on an unattended run.
  export DISABLE_AUTOUPDATER=1
}
