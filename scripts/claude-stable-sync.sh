#!/bin/bash
# claude-stable-sync.sh: keep a stable-path copy of Claude Code for the Mac
# mini's unattended jobs (ADR-0115). launchd job eu.drafto.claude-stable-sync
# runs it every 5 min from the primary checkout on the internal disk.
#
# macOS keeps the "access files on a removable volume" grant per program, and a
# claude without it raises a prompt that freezes the factory volume until it is
# answered. Unattended jobs run the build at $CLAUDE_STABLE_DIR/claude
# (scripts/lib/claude-stable.sh puts it first on PATH), which only this script
# changes. What identifies the program depends on how the build is packaged:
#
#   - An app bundle (…/claude.app/Contents/MacOS/claude) is identified by its
#     bundle ID, so its grant holds at any path (ADR-0124). Its signature seals
#     Info.plist and the bundle's resources, so the executable alone never
#     verifies: the whole claude.app is copied into its own directory under
#     <stable>/bundles/, and $CLAUDE_STABLE_DIR/claude is a symlink into it.
#   - A bare executable is identified by its path, so it is copied to
#     $CLAUDE_STABLE_DIR/claude itself. TCC checks that grant against the code
#     requirement it stored, which every Anthropic build satisfies, so
#     replacing the file in place keeps it.
#
# The copy is made only from a build that passes `codesign --verify --strict`
# against a FIXED requirement: identifier com.anthropic.claude-code, an Apple
# anchor, and Anthropic's Developer ID team Q6L2SF6YDW. Never the requirement
# the build declares about itself, which a forged one could write so that
# it passes. Anything else is refused: it would not match the stored grant,
# and nothing else may land first on the factory's PATH.
#
# $CLAUDE_STABLE_DIR/claude is replaced atomically (prepare, verify, rename). A
# claude already running keeps its build: a bare file by its inode, a bundle
# because a superseded copy stays on disk for seven days, well past the longest
# known freeze (59 h).
#
# Knobs (tests): CLAUDE_STABLE_SRC (default ~/.local/bin/claude),
# CLAUDE_STABLE_DIR, CLAUDE_STABLE_CODESIGN (default /usr/bin/codesign).

set -euo pipefail

SRC_LINK="${CLAUDE_STABLE_SRC:-$HOME/.local/bin/claude}"
DEST_DIR="${CLAUDE_STABLE_DIR:-$HOME/.local/share/claude-stable/bin}"
# Absolute, because the bundle symlink's target is built from it. The script
# works from $HOME, so that is what a relative path means here.
[[ "$DEST_DIR" == /* ]] || DEST_DIR="$HOME/$DEST_DIR"
CODESIGN="${CLAUDE_STABLE_CODESIGN:-/usr/bin/codesign}"
BUNDLES_DIR="$(dirname "$DEST_DIR")/bundles"
EXPECTED_ID="com.anthropic.claude-code"
EXPECTED_TEAM="Q6L2SF6YDW"
# codesign's inline requirement syntax: a leading "=" means the text itself.
REQUIREMENT="=identifier \"$EXPECTED_ID\" and anchor apple generic and certificate leaf[subject.OU] = $EXPECTED_TEAM"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] claude-stable-sync: $*"; }

# Never from a directory on an external volume: this job must not raise the
# prompt it exists to avoid.
cd "$HOME"

# Is <file or bundle> validly signed AND does it satisfy Anthropic's fixed requirement?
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
tmp="$DEST_DIR/.claude.tmp.$$"
new_copy=""
trap 'rm -f "$tmp"; if [[ -n "$new_copy" ]]; then rm -rf "$new_copy"; fi' EXIT
umask 022

IN_BUNDLE="Contents/MacOS/claude"
current=$(readlink "$dest" 2>/dev/null || true) # empty for a bare file

live_copy="${current%/*.app/"$IN_BUNDLE"}"      # its bundles/<copy> directory

# Copies superseded over seven days ago go first, on every run: expiry then
# doesn't wait for the next release, and the space is free before a new copy.
# A failed cleanup never holds back the sync.
if [[ -d "$BUNDLES_DIR" ]]; then
  # -mmin, not -mtime: BSD and GNU find round days differently. The live copy is
  # excluded by its own name (digits and a dot), not by -path: find reads that
  # as a pattern, so a [ or * in $HOME would stop it matching.
  find "$BUNDLES_DIR" -mindepth 1 -maxdepth 1 -type d ! -name "${live_copy##*/}" -mmin +10080 \
    -exec rm -rf {} + || log "could not remove every expired copy in $BUNDLES_DIR; continuing"
fi

# Are bundles <a> and <b> identical? A symlink standing in for a file counts as
# a difference: it would tie the copy to the installer's build. So does any
# message, because Apple's diff exits 0 past a directory it cannot read.
same_bundle() {
  local out
  out=$(diff -rq --no-dereference "$1" "$2" 2>&1) && [[ -z "$out" ]]
}

# Points $dest at the verified $tmp.
activate() {
  # The seven days start when a copy is superseded, not when it was made.
  if [[ "$current" == "$BUNDLES_DIR"/* && -d "$live_copy" ]]; then
    touch "$live_copy"
  fi
  # Cleared before the rename: a run stopped right after it must not delete
  # the copy it just made live. One stopped before it leaves a copy to expire.
  new_copy=""
  mv -f "$tmp" "$dest"
}

if [[ "$src" == *.app/"$IN_BUNDLE" ]]; then
  src_app="${src%/"$IN_BUNDLE"}"
  # The whole bundle, not just the executable: a damaged copy is replaced too.
  # -x is what prefer_stable_claude tests before it uses the copy.
  if [[ -n "$current" && -x "$dest" ]] && same_bundle "$src_app" "${current%/"$IN_BUNDLE"}"; then
    exit 0 # already current: the common case, kept silent
  fi
  mkdir -p "$DEST_DIR" "$BUNDLES_DIR"
  new_copy="$BUNDLES_DIR/$(date '+%Y%m%dT%H%M%S').$$"
  mkdir "$new_copy"
  app="$new_copy/$(basename "$src_app")"
  cp -R "$src_app" "$app"
  if ! anthropic_signed "$app"; then
    log "REFUSED the copy of $src_app: its signature did not verify; keeping the current copy"
    exit 1
  fi
  ln -s "$app/$IN_BUNDLE" "$tmp"
  activate
else
  if [[ -f "$dest" && ! -L "$dest" && -x "$dest" ]] && cmp -s "$src" "$dest"; then
    exit 0 # already current: the common case, kept silent
  fi
  mkdir -p "$DEST_DIR"
  cp "$src" "$tmp"
  chmod 755 "$tmp"
  if ! anthropic_signed "$tmp"; then
    log "REFUSED the copy of $src: its signature did not verify; keeping the current copy"
    exit 1
  fi
  activate
fi
log "synced $src -> $dest"
