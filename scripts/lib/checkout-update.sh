# shellcheck shell=bash
# Fast-forward a checkout to origin/main, for jobs that run straight from the
# operator's primary checkout (ADR-0126). Sourced, bash 3.2-compatible.
#
# That checkout is someone's working tree, so this never resets it: anything
# but a clean `main` that can fast-forward is left alone.
#
# A nightly job or a release build reads these files for a long time, and a
# release lane tags HEAD at the end. The patterns are anchored to the start of
# the command line: claude sessions carry whole prompts in theirs, and one that
# merely mentions fastlane must not hold updates back.
checkout_in_use() {
  pgrep -f '^[^ ]*bash [^ ]*scripts/nightly-(support|audit)\.sh' >/dev/null 2>&1 \
    || pgrep -f '^[^ ]*node [^ ]*pnpm[^ ]* (run )?release:' >/dev/null 2>&1 \
    || pgrep -f '^[^ ]*(ruby|fastlane)[^ ]* .*fastlane' >/dev/null 2>&1
}

# fast_forward_checkout <root>
#   Prints one line saying what happened.
#   Returns 0 already current, 10 updated, 1 not updated (the line says why).
fast_forward_checkout() {
  local root="$1" branch before after err
  branch=$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "detached HEAD")
  if [[ "$branch" != "main" ]]; then
    echo "checkout is on $branch, not main"
    return 1
  fi
  # Untracked files don't count: a stray one would block updates for good, and
  # git refuses a merge that would overwrite one.
  if ! err=$(git -C "$root" status --porcelain --untracked-files=no 2>&1); then
    echo "git status failed: $(echo "$err" | head -n 1)"
    return 1
  fi
  if [[ -n "$err" ]]; then
    echo "checkout has uncommitted changes"
    return 1
  fi
  if checkout_in_use; then
    echo "a nightly job or release build is running"
    return 1
  fi
  # A dead connection must not hold the caller's lock.
  if ! err=$(GIT_TERMINAL_PROMPT=0 git -C "$root" \
      -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 \
      fetch --quiet origin main 2>&1); then
    echo "fetch failed: $(echo "$err" | head -n 1)"
    return 1
  fi
  # Again, because a job may have started during the fetch.
  if checkout_in_use; then
    echo "a nightly job or release build is running"
    return 1
  fi
  before=$(git -C "$root" rev-parse HEAD)
  if ! err=$(git -C "$root" merge --ff-only --quiet FETCH_HEAD 2>&1); then
    echo "fast-forward failed: $(echo "$err" | head -n 1)"
    return 1
  fi
  after=$(git -C "$root" rev-parse HEAD)
  if [[ "$before" == "$after" ]]; then
    echo "already current at ${after:0:8}"
    return 0
  fi
  echo "updated ${before:0:8} to ${after:0:8}"
  return 10
}
