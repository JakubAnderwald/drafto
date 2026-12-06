#!/bin/bash
# claude-stable-sync.sh: keep a stable-path copy of Claude Code for the Mac
# mini's unattended jobs (ADR-0115). launchd job eu.drafto.claude-stable-sync
# runs it every 5 min from the primary checkout on the internal disk.
#
# macOS grants "access files on a removable volume" per binary PATH, and Claude
# Code installs every release at a new path, so each update made the first
# unattended claude raise a new prompt, and the factory volume froze until it
# was answered. Unattended jobs instead run the copy at $CLAUDE_STABLE_DIR/claude
# (scripts/lib/claude-stable.sh puts it first on PATH). Its grant is clicked
# once. TCC checks that grant against the code requirement it stored, which
# every Anthropic build satisfies, so replacing the file in place keeps it.
#
# The copy is made only from a binary that passes `codesign --verify --strict`
# against a FIXED requirement: identifier com.anthropic.claude-code, an Apple
# anchor, and Anthropic's Developer ID team Q6L2SF6YDW. Never the requirement
# the binary declares about itself, which a forged binary could write so that
# it passes. Anything else is refused: it would not match the stored grant,
# and nothing else may land first on the factory's PATH.
#
# The file is replaced atomically (copy to a temp name, verify, rename), so a
# claude already running from the old copy keeps its inode.
#
# Knobs (tests): CLAUDE_STABLE_SRC (default ~/.local/bin/claude),
# CLAUDE_STABLE_DIR, CLAUDE_STABLE_CODESIGN (default /usr/bin/codesign).

set -euo pipefail

SRC_LINK="${CLAUDE_STABLE_SRC:-$HOME/.local/bin/claude}"
DEST_DIR="${CLAUDE_STABLE_DIR:-$HOME/.local/share/claude-stable/bin}"
CODESIGN="${CLAUDE_STABLE_CODESIGN:-/usr/bin/codesign}"
EXPECTED_ID="com.anthropic.claude-code"
EXPECTED_TEAM="Q6L2SF6YDW"
# codesign's inline requirement syntax: a leading "=" means the text itself.
REQUIREMENT="=identifier \"$EXPECTED_ID\" and anchor apple generic and certificate leaf[subject.OU] = $EXPECTED_TEAM"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] claude-stable-sync: $*"; }

# Never from a directory on an external volume: this job must not raise the
# prompt it exists to avoid.
cd "$HOME"

# Is <file> validly signed AND does it satisfy Anthropic's fixed requirement?
anthropic_signed() {
  "$CODESIGN" --verify --strict -R "$REQUIREMENT" "$1" >/dev/null 2>&1
}

src=$(readlink -f "$SRC_LINK" 2>/dev/null || true)
if [[ -z "$src" || ! -f "$src" || ! -x "$src" ]]; then
  log "no claude binary behind $SRC_LINK; nothing to sync"
  exit 0
fi

# Verified on every run, before the "already current" shortcut: a copy is
# only ever trusted because the binary it equals passes the check now.
if ! anthropic_signed "$src"; then
  log "REFUSED $src: not signed by Anthropic ($EXPECTED_ID, team $EXPECTED_TEAM); keeping the current copy"
  exit 1
fi

dest="$DEST_DIR/claude"
if [[ -f "$dest" ]] && cmp -s "$src" "$dest"; then
  exit 0 # already current: the common case, kept silent
fi

umask 022
mkdir -p "$DEST_DIR"
tmp="$DEST_DIR/.claude.tmp.$$"
trap 'rm -f "$tmp"' EXIT
cp "$src" "$tmp"
chmod 755 "$tmp"
if ! anthropic_signed "$tmp"; then
  log "REFUSED the copy of $src: its signature did not verify; keeping the current copy"
  exit 1
fi
mv -f "$tmp" "$dest"
trap - EXIT
log "synced $src -> $dest"
