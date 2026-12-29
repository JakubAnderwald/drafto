#!/bin/bash
# launchd entrypoint that runs factory-agent.sh's tick-driven modes
# back-to-back under a single mutex, so one 5-min launchd cycle walks
# the full pipeline. It walks the board right to left (ADR-0068): finish work
# already in flight before starting more, so release → watch → browser →
# implement → plan.
#
# Modes (per scripts/factory-agent.sh):
#   --plan       Ready → Plan Review (or Blocked). Real work in every phase.
#   --implement  In Progress → In Review. Phase A: no-op (logged + exit 0).
#   --watch      In Review → In Test (via Testing with FACTORY_VERIFY=1,
#                ADR-0053). Phase B+ feature; Phase A: no-op.
#   --release    Approved → Released. Phase B+: migration gate + squash-merge
#                of the green PR a human dragged to Approved; Phase A: no-op.
#                FACTORY_TRAIN=1: Approved → On Beta (the release train).
#
# Release train (FACTORY_TRAIN=1): scripts/release-train.sh runs right after
# --release. It collects the On Beta cards on one Release issue, builds the
# candidates from main and ships them once the operator drags the Release
# issue to Approved. With FACTORY_TRAIN unset or 0 the loop never starts it.
#
# --release is edge-triggered by the human Approved drag (ADR-0026), but it's
# cheap to poll every tick: with no Approved cards it's a single board query
# that exits in ~2s. Beta-channel dispatch (iOS/Android/macOS) stays a Phase D
# concern and is not part of --release yet.
#
# Mutex: macOS lacks flock(1); use a mkdir-based lock. If the previous
# tick is still running, exit cleanly without waiting.
#
# Shebang bypass: invoke the agent as `bash "$AGENT"` instead of letting
# the kernel resolve the script's `#!/bin/bash` shebang. On macOS 26.3.1
# (and likely related builds), launching a `#!/bin/bash` script from a
# child of a launchd-spawned bash hangs at `_dyld_start` indefinitely.
# Calling `bash <path>` explicitly sidesteps that resolution path.
# Verified pattern carried over from support-agent-loop.sh.

set -euo pipefail

LOCK_DIR="/tmp/drafto-factory-agent.lock"
LOCK_PID_FILE="$LOCK_DIR/pid"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# claude from its stable path (ADR-0115), for the toolchain probe below.
# Fail-open: a checkout without the helper runs as before.
if [[ -f "$SCRIPT_DIR/lib/claude-stable.sh" ]]; then
  # shellcheck source=lib/claude-stable.sh
  source "$SCRIPT_DIR/lib/claude-stable.sh"
  prefer_stable_claude
fi
AGENT="$SCRIPT_DIR/factory-agent.sh"
PHASE="${FACTORY_PHASE:-A}"

# mkdir is the atomic lock. If it's already held, check whether the owning PID is
# still alive: a tick SIGKILL'd mid-run (reboot, OOM, or force-killing the
# documented _dyld_start hang) never fires the EXIT trap, so the lock dir leaks
# and every later tick would exit here forever. Reap a stale lock (dead/unknown
# owner) so the factory recovers on its own instead of dead-stopping silently.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  STALE_PID=$(cat "$LOCK_PID_FILE" 2>/dev/null || echo "")
  if [[ -n "$STALE_PID" ]] && kill -0 "$STALE_PID" 2>/dev/null; then
    exit 0  # previous tick genuinely still running
  fi
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    exit 0  # lost a race to a concurrent tick; let that one run
  fi
fi
echo "$$" > "$LOCK_PID_FILE" 2>/dev/null || true
trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT

_ts() { date "+%Y-%m-%d %H:%M:%S"; }

# ── Stage marker for the stuck-tick watchdog (ADR-0108) ──
# Writes "<stage> <epoch>" to $LOCK_DIR/stage before each step, so the
# watchdog (scripts/lib/tick-watchdog.mjs, its own launchd job) can say where a
# stuck tick stopped. On 2026-11-27 a tick sat 34 h on a macOS dialog between
# "self-update: synced" and "--release run started" and nothing said which step
# it was in. The file lives in the lock dir, so it goes with the lock (EXIT
# trap, stale-lock reap, re-exec). A failed write never fails the tick.
_stage() { { printf '%s %s\n' "$1" "$(date +%s)" >"$LOCK_DIR/stage"; } 2>/dev/null || true; }

# ── Self-update: only ever run reviewed, CI-gated code from origin/main ──
# The factory deploys from a dedicated git worktree pinned to main (detached
# HEAD; see docs/operations/factory-runbook.md → "Deployment"). Fast-forward to
# the latest origin/main at the start of every tick so a merged fix — or a
# revert — goes live on the very next cycle with zero manual pull, and the
# factory can never again run unmerged, un-CI'd code (the failure mode that
# shipped the bash-3.2 --release crash). Runs INSIDE the mutex so two ticks
# can't reset the tree out from under each other. Set FACTORY_AUTOPULL=0 for
# ad-hoc local runs against a dirty tree.
if [[ "${FACTORY_AUTOPULL:-1}" == "1" ]]; then
  _stage self-update
  _loop_before="$(shasum "${BASH_SOURCE[0]}" 2>/dev/null | awk '{print $1}')"
  # Keep git's own stderr: the old "(offline?)" guess hid the Xcode-license
  # outage for hours. Log git's first line so the real cause is visible.
  if _git_err=$(git -C "$SCRIPT_DIR" fetch --quiet origin main 2>&1); then
    if _git_err=$(git -C "$SCRIPT_DIR" reset --hard --quiet origin/main 2>&1); then
      echo "[$(_ts)] self-update: synced to origin/main @ $(git -C "$SCRIPT_DIR" rev-parse --short HEAD)"
    else
      echo "[$(_ts)] self-update: reset to origin/main FAILED: $(echo "$_git_err" | head -n 1); running the checked-out tree as-is" >&2
    fi
  else
    echo "[$(_ts)] self-update: fetch origin main FAILED: $(echo "$_git_err" | head -n 1); running the checked-out tree as-is" >&2
  fi
  # If this wrapper itself changed in the sync, the running bash is now executing
  # a stale file (byte-offset reads can misbehave). Re-exec the fresh copy once;
  # the guard env prevents an infinite loop, and we drop the lock first so the
  # re-exec's fresh run can re-acquire it (exec replaces the process, so the EXIT
  # trap never fires to release it for us).
  _loop_after="$(shasum "${BASH_SOURCE[0]}" 2>/dev/null | awk '{print $1}')"
  if [[ -n "$_loop_before" && "$_loop_before" != "$_loop_after" && "${FACTORY_LOOP_REEXECED:-0}" != "1" ]]; then
    echo "[$(_ts)] self-update: loop wrapper changed; re-exec'ing the new version"
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    export FACTORY_LOOP_REEXECED=1
    exec /bin/bash "${BASH_SOURCE[0]}"
  fi
fi

# ── Toolchain health: refuse to run on a broken host ──
# Probes git / gh / claude. On a broken tool it skips the tick (exit 3); after
# a couple of consecutive failures it pauses the factory with a `toolchain:`
# reason, emails the operator with the exact fix and files one factory-failure
# issue, then resumes on its own once the probes pass. Added after the
# 2026-10-04 unaccepted-Xcode-license outage, where every git call failed for
# hours while each mode still exited 0 and nobody was told. See
# scripts/lib/toolchain-health.mjs and the runbook's "Automatic toolchain
# pause".
#
# Runs AFTER self-update so a bad health-check commit can always be fixed by
# merging to main (with git broken, self-update just fails harmlessly first).
# Fails OPEN: only exit 3 (a probed tool is broken) skips the tick. A crash of
# the check itself (corrupt state file, full disk, a bug) is logged and the
# tick runs as before, so the check can never become a silent dead stop.
_stage health-check
if [[ -f "$HOME/drafto-secrets/support-env.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/drafto-secrets/support-env.sh"
fi
if [[ "${FACTORY_HEALTHCHECK:-1}" == "1" ]]; then
  _health_rc=0
  node "$SCRIPT_DIR/lib/toolchain-health.mjs" check \
    --repo "$SCRIPT_DIR/.." \
    --state-file "$SCRIPT_DIR/../logs/factory-state.json" \
    --to "${SUPPORT_ADMIN_EMAIL:-jakub@anderwald.info}" >&2 || _health_rc=$?
  if [[ "$_health_rc" -eq 3 ]]; then
    echo "[$(_ts)] toolchain-health: unhealthy; skipping this tick (details on the line above)" >&2
    exit 0
  elif [[ "$_health_rc" -ne 0 ]]; then
    echo "[$(_ts)] toolchain-health: check itself failed (rc=$_health_rc); running the tick anyway" >&2
  fi
fi

# Right to left (ADR-0068): the modes nearest Released run first, so work
# in flight moves on before the factory takes on more. --release merges
# before any Claude call can hit a session limit and pause the tick;
# --watch frees what it can before --implement looks for a free slot;
# --plan, which only adds work, goes last.
#
# Each mode is independent; if one fails, still try the others so a
# transient GitHub hiccup in one mode doesn't starve the rest. Use the
# absolute /bin/bash rather than relying on PATH — launchd's PATH is
# minimal and a missing `bash` lookup here would silently no-op the tick.
_stage release
/bin/bash "$AGENT" --release   --phase "$PHASE" || true
_stage release-train
# Release train, right after --release so a card merged this tick is on the
# Release issue at once. First the switch is mirrored into
# logs/release-train.json (`enabled`), which the support pipeline reads to
# know whether a merged web fix is live yet. With the train off that write
# happens only once the file exists (the train ran before), so a factory that
# never used the train is left exactly as it was. The runner starts only once
# that write succeeded: it can stage drafto.eu (Vercel auto-assignment off),
# and while the file still says `enabled: false` the support agent would tell
# a reporter their merged web fix is live when it is held back. So a failed
# set-enabled skips the train for this tick. Each step needs its file: a
# checkout without the train skips it, and neither can fail the tick.
RELEASE_TRAIN_CLI="$SCRIPT_DIR/lib/release-train.mjs"
RELEASE_TRAIN_RUNNER="$SCRIPT_DIR/release-train.sh"
_train_on=0
if [[ "${FACTORY_TRAIN:-0}" == "1" ]]; then _train_on=1; fi
_train_enabled_ok=1
if [[ -f "$RELEASE_TRAIN_CLI" ]] \
    && [[ "$_train_on" -eq 1 || -f "$SCRIPT_DIR/../logs/release-train.json" ]]; then
  if ! node "$RELEASE_TRAIN_CLI" set-enabled --value "$_train_on" >/dev/null; then
    _train_enabled_ok=0
    if [[ "$_train_on" -eq 1 ]]; then
      echo "[$(_ts)] release-train: set-enabled --value 1 failed; skipping the release train this tick, so it can't stage drafto.eu while the support pipeline still reads the previous value" >&2
    else
      echo "[$(_ts)] release-train: set-enabled --value 0 failed; the support pipeline reads the previous value" >&2
    fi
  fi
fi
if [[ "$_train_on" -eq 1 && "$_train_enabled_ok" -eq 1 && -f "$RELEASE_TRAIN_RUNNER" ]]; then
  /bin/bash "$RELEASE_TRAIN_RUNNER" || true
fi
_stage watch
/bin/bash "$AGENT" --watch     --phase "$PHASE" || true
# After --watch, which writes this tick's candidates, and after --release, so
# a Chrome session (up to FACTORY_BROWSER_TIMEOUT_SEC) never delays a merge.
# Before --implement and --plan: verifying a card moves it towards In Test,
# which is finishing work, not starting it. A no-op unless FACTORY_BROWSER=1
# (ADR-0051).
_stage browser
/bin/bash "$AGENT" --browser   --phase "$PHASE" || true
_stage implement
/bin/bash "$AGENT" --implement --phase "$PHASE" || true
_stage plan
/bin/bash "$AGENT" --plan      --phase "$PHASE" || true
