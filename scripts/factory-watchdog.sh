#!/bin/bash
# launchd entrypoint for the stuck-tick watchdog (ADR-0108): eu.drafto.factory-watchdog,
# every 10 min. ALERT ONLY.
#
# On 2026-11-27 a factory tick sat for 34 h on a macOS approval dialog while
# holding factory-agent-loop.sh's lock, and nothing alerted: while a tick runs,
# launchd starts no new eu.drafto.factory instance and the loop's own lock makes
# any other invocation exit 0. So the check has to live in its own job. This
# wrapper runs `node scripts/lib/tick-watchdog.mjs check`, which reads the loop's
# lock and emails the operator when the tick holding it has run too long.
#
# It never kills or signals the tick, or anything else: killing the tick could
# dismiss the dialog it waits on, and the fix is someone unlocking the Mac mini
# and answering it. The one process this wrapper ever stops is its own node
# child, after FACTORY_WATCHDOG_TIMEOUT_SEC (default 240 s), because node itself
# may be what a dialog is blocking. In that case it writes a bash-only line to
# the watchdog log, so the timeout is on record even when node can't run.
# Liveness checks on other pids use `ps`, never `kill -0`.
#
# The 240 s default sits above the node check's own worst case
# (tick-watchdog.mjs's WORST_CASE_RUN_MS: two `ps` calls at 20 s and two
# zoho-cli sends at 60 s, 160 s in all; a test ties the two). So this kill only
# fires when node itself is wedged, never in the middle of a slow but working
# run, where it would leave a zoho-cli with no timer and a sent email that
# might not be recorded yet.
#
# Mutex: its own mkdir lock, separate from the loop's, with the loop's
# stale-pid reaping, so a watchdog run SIGKILL'd mid-run can't stop the next.
#
# Invocation: node is a binary, started directly like the loop's
# toolchain-health check. The plist starts this file as `/bin/bash <path>`
# rather than through its shebang, for the _dyld_start hang described in
# factory-agent-loop.sh's header.
#
# Knobs: FACTORY_WATCHDOG=0 makes every run a no-op. FACTORY_WATCHDOG_STUCK_MIN
# and FACTORY_WATCHDOG_LOCK_DIR are read by tick-watchdog.mjs.

set -euo pipefail

if [[ "${FACTORY_WATCHDOG:-1}" == "0" ]]; then
  exit 0
fi

SELF_LOCK_DIR="${FACTORY_WATCHDOG_SELF_LOCK:-/tmp/drafto-factory-watchdog.lock}"
SELF_LOCK_PID_FILE="$SELF_LOCK_DIR/pid"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WATCHDOG_LOG="${FACTORY_WATCHDOG_LOG:-$REPO_ROOT/logs/factory/tick-watchdog.log}"
WATCHDOG_STATE="${FACTORY_WATCHDOG_STATE:-$REPO_ROOT/logs/factory/tick-watchdog.json}"
STDOUT_LOG="${FACTORY_WATCHDOG_STDOUT_LOG:-/Users/jakub/code/drafto/logs/launchd-factory-stdout.log}"
# Used when the state file on the factory volume can't be written (a full
# volume): the internal disk, beside the launchd logs.
WATCHDOG_FALLBACK_STATE="${FACTORY_WATCHDOG_FALLBACK_STATE:-$(dirname "$STDOUT_LOG")/tick-watchdog-state.json}"
TIMEOUT_SEC="${FACTORY_WATCHDOG_TIMEOUT_SEC:-240}"

_ts() { date "+%Y-%m-%d %H:%M:%S"; }

# Is <pid> alive? Asked of ps, so no signal is ever sent to it.
_pid_alive() { ps -p "$1" >/dev/null 2>&1; }

if ! mkdir "$SELF_LOCK_DIR" 2>/dev/null; then
  STALE_PID=$(cat "$SELF_LOCK_PID_FILE" 2>/dev/null || echo "")
  if [[ -n "$STALE_PID" ]] && _pid_alive "$STALE_PID"; then
    exit 0 # the previous watchdog run is still going
  fi
  rm -rf "$SELF_LOCK_DIR" 2>/dev/null || true
  if ! mkdir "$SELF_LOCK_DIR" 2>/dev/null; then
    exit 0 # lost a race to a concurrent run
  fi
fi
echo "$$" >"$SELF_LOCK_PID_FILE" 2>/dev/null || true
trap 'rm -rf "$SELF_LOCK_DIR" 2>/dev/null || true' EXIT

# SUPPORT_ADMIN_EMAIL, like the loop.
if [[ -f "$HOME/drafto-secrets/support-env.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/drafto-secrets/support-env.sh"
fi

{ mkdir -p "$(dirname "$WATCHDOG_LOG")"; } 2>/dev/null || true

node "$SCRIPT_DIR/lib/tick-watchdog.mjs" check \
  --state-file "$WATCHDOG_STATE" \
  --fallback-state-file "$WATCHDOG_FALLBACK_STATE" \
  --log-file "$WATCHDOG_LOG" \
  --stdout-log "$STDOUT_LOG" \
  --to "${SUPPORT_ADMIN_EMAIL:-jakub@anderwald.info}" >&2 &
NODE_PID=$!

_waited=0
while kill -0 "$NODE_PID" 2>/dev/null; do
  if ((_waited >= TIMEOUT_SEC)); then
    kill -KILL "$NODE_PID" 2>/dev/null || true
    wait "$NODE_PID" 2>/dev/null || true
    _msg="[$(_ts)] tick-watchdog: node check did not finish in ${TIMEOUT_SEC}s and was killed (pid $NODE_PID); node itself may be blocked by a macOS dialog. Check the Mac mini's screen."
    { echo "$_msg" >>"$WATCHDOG_LOG"; } 2>/dev/null || true
    echo "$_msg" >&2
    exit 0
  fi
  sleep 1
  _waited=$((_waited + 1))
done

_rc=0
wait "$NODE_PID" || _rc=$?
case "$_rc" in
  0) ;;
  3) echo "[$(_ts)] tick-watchdog: a factory tick is stuck (details on the line above)" >&2 ;;
  *) echo "[$(_ts)] tick-watchdog: check itself failed (rc=$_rc)" >&2 ;;
esac
exit 0
