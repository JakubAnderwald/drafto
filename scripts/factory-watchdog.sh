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
# and answering it. The only processes this wrapper ever stops are its own:
# the node check, after FACTORY_WATCHDOG_TIMEOUT_SEC (default 240 s), because
# node itself may be what a dialog is blocking, and a frozen-volume alert's
# zoho-cli send, after FACTORY_WATCHDOG_SEND_TIMEOUT_SEC (default 90 s). After
# a node timeout it writes a bash-only line to the watchdog log, so the timeout
# is on record even when node can't run, and from the second timeout in a row
# it emails the operator from the internal disk (ADR-0115).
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
# Knobs: FACTORY_WATCHDOG=0 makes every run a no-op. FACTORY_WATCHDOG_STUCK_MIN,
# FACTORY_WATCHDOG_DIALOG_STUCK_MIN and FACTORY_WATCHDOG_LOCK_DIR are read by
# tick-watchdog.mjs.

set -euo pipefail

if [[ "${FACTORY_WATCHDOG:-1}" == "0" ]]; then
  exit 0
fi

SELF_LOCK_DIR="${FACTORY_WATCHDOG_SELF_LOCK:-/tmp/drafto-factory-watchdog.lock}"
SELF_LOCK_PID_FILE="$SELF_LOCK_DIR/pid"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# The factory checkout the check watches. The plist runs this wrapper from the
# primary checkout on the internal disk and points this at the factory volume
# (ADR-0115): a wrapper on a frozen volume can't even be read by bash.
FACTORY_ROOT="${FACTORY_WATCHDOG_FACTORY_ROOT:-$REPO_ROOT}"
# The primary checkout on the internal disk: launchd logs and the zoho-cli the
# frozen-volume alert sends with.
PRIMARY_ROOT="${FACTORY_WATCHDOG_PRIMARY_ROOT:-/Users/jakub/code/drafto}"
WATCHDOG_LOG="${FACTORY_WATCHDOG_LOG:-$FACTORY_ROOT/logs/factory/tick-watchdog.log}"
WATCHDOG_STATE="${FACTORY_WATCHDOG_STATE:-$FACTORY_ROOT/logs/factory/tick-watchdog.json}"
STDOUT_LOG="${FACTORY_WATCHDOG_STDOUT_LOG:-$PRIMARY_ROOT/logs/launchd-factory-stdout.log}"
# Used when the state file on the factory volume can't be written (a full
# volume): the internal disk, beside the launchd logs.
WATCHDOG_FALLBACK_STATE="${FACTORY_WATCHDOG_FALLBACK_STATE:-$(dirname "$STDOUT_LOG")/tick-watchdog-state.json}"
TIMEOUT_SEC="${FACTORY_WATCHDOG_TIMEOUT_SEC:-240}"
# Frozen-volume alert (ADR-0115): its bookkeeping lives on the internal disk too.
FROZEN_STREAK_FILE="${FACTORY_WATCHDOG_FROZEN_STREAK:-$(dirname "$STDOUT_LOG")/tick-watchdog-node-timeouts}"
FROZEN_ALERTED_FILE="$FROZEN_STREAK_FILE.alerted"
# One file per alerted incident whose "recovered" email hasn't gone out yet.
FROZEN_RECOVERED_PREFIX="$FROZEN_STREAK_FILE.recovered-pending."
FROZEN_ALERT_AFTER="${FACTORY_WATCHDOG_FROZEN_ALERT_AFTER:-2}"
ZOHO_CLI="${FACTORY_WATCHDOG_ZOHO_CLI:-$PRIMARY_ROOT/scripts/lib/zoho-cli.mjs}"
SEND_TIMEOUT_SEC="${FACTORY_WATCHDOG_SEND_TIMEOUT_SEC:-90}"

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

ALERT_TO="${SUPPORT_ADMIN_EMAIL:-jakub@anderwald.info}"

# ── Frozen-volume alert (ADR-0115) ──────────────────────────────────────────
# While macOS waits on a "wants access to files on a removable volume" prompt,
# every new access to the factory volume waits too, node's included, so
# tick-watchdog.mjs can't send its own email. On 2-5 Dec 2026 the watchdog
# logged a timeout every 15 min for 59 h and nobody heard. From the second
# timeout in a row, this sends one email per incident through the primary
# checkout's zoho-cli: node on the internal disk kept working throughout (the
# support agent ran the whole time). A "recovered" email follows once a check
# finishes again.

# Send <subject> <body> to ALERT_TO. Returns 0 when zoho-cli exits 0 within
# SEND_TIMEOUT_SEC. Runs from $HOME, never from the factory volume.
_send_email() {
  local body_file rc=0 waited=0
  body_file=$(mktemp "${TMPDIR:-/tmp}/factory-watchdog-mail.XXXXXX") || return 1
  printf '%s\n' "$2" >"$body_file"
  (cd "$HOME" && exec node "$ZOHO_CLI" send --to "$ALERT_TO" --subject "$1" --body-file "$body_file") >&2 &
  SEND_PID=$!
  while kill -0 "$SEND_PID" 2>/dev/null; do
    if ((waited >= SEND_TIMEOUT_SEC)); then
      kill -KILL "$SEND_PID" 2>/dev/null || true
      wait "$SEND_PID" 2>/dev/null || true
      rm -f "$body_file"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$SEND_PID" || rc=$?
  rm -f "$body_file"
  return "$rc"
}

# Called after the node check was killed: count it, and alert once the streak
# reaches FROZEN_ALERT_AFTER.
_frozen_timeout() {
  local count=0 since=""
  if [[ -f "$FROZEN_STREAK_FILE" ]]; then
    { read -r count && read -r since; } <"$FROZEN_STREAK_FILE" || true
  fi
  [[ "$count" =~ ^[0-9]+$ ]] || count=0
  [[ -n "$since" ]] || since="$(_ts)"
  count=$((count + 1))
  if ! { mkdir -p "$(dirname "$FROZEN_STREAK_FILE")" &&
    printf '%s\n%s\n' "$count" "$since" >"$FROZEN_STREAK_FILE"; } 2>/dev/null; then
    echo "[$(_ts)] tick-watchdog: can't write $FROZEN_STREAK_FILE; the frozen-volume alert can't count timeouts" >&2
  fi
  ((count >= FROZEN_ALERT_AFTER)) || return 0
  [[ -e "$FROZEN_ALERTED_FILE" ]] && return 0

  local installed stable body
  installed=$(readlink -f "$HOME/.local/bin/claude" 2>/dev/null || echo "unknown")
  stable="${CLAUDE_STABLE_DIR:-$HOME/.local/share/claude-stable/bin}/claude"
  body="The factory watchdog's check has not finished in ${TIMEOUT_SEC}s for $count runs in a row (since $since).

The usual cause is a macOS prompt on the Mac mini's screen: \"… wants access to files on a removable volume\" (Polish: \"chce uzyskać dostęp do plików na woluminie wymiennym\"). Until someone answers it, every new access to the factory volume waits, so no factory tick can run.

What to do: unlock the Mac mini and click Allow (Pozwól). The factory resumes on its own, and a \"recovered\" email follows.

The prompt usually names a Claude Code build that an unattended job started:
  installer's current build: $installed
  stable copy for unattended jobs: $stable
If it names a versioned build (…/claude/versions/<n>), that job doesn't use the stable copy yet (ADR-0115)."
  if _send_email "Drafto factory frozen: a macOS prompt is waiting (since $since)" "$body"; then
    : >"$FROZEN_ALERTED_FILE" 2>/dev/null || true
    echo "[$(_ts)] tick-watchdog: emailed the frozen-volume alert after $count node timeouts" >&2
  else
    echo "[$(_ts)] tick-watchdog: the frozen-volume alert could not be sent; retrying next run" >&2
  fi
}

# Called after a check that completed (rc 0 or 3): close an open incident at
# once, so a new freeze is alerted afresh. An incident that reached the alert
# threshold queues a "recovered" email in its own pending file, also when its
# alert could not be sent (the recovered email then says so, so the operator
# hears about the freeze either way). The active records are removed only once
# that file is written; if it can't be, they stay for the next completed check.
_frozen_close_incident() {
  [[ -e "$FROZEN_STREAK_FILE" ]] || return 0
  local count=0 since=""
  { read -r count && read -r since; } <"$FROZEN_STREAK_FILE" 2>/dev/null || true
  [[ "$count" =~ ^[0-9]+$ ]] || count=0
  if [[ -e "$FROZEN_ALERTED_FILE" ]] || ((count >= FROZEN_ALERT_AFTER)); then
    local alerted=yes
    [[ -e "$FROZEN_ALERTED_FILE" ]] || alerted=no
    if ! { printf '%s\n%s\n' "${since:-an unknown time}" "$alerted" \
      >"$FROZEN_RECOVERED_PREFIX$(date +%s).$$"; } 2>/dev/null; then
      echo "[$(_ts)] tick-watchdog: can't queue the recovered email; keeping the incident open" >&2
      return 0
    fi
  fi
  rm -f "$FROZEN_STREAK_FILE" "$FROZEN_ALERTED_FILE" 2>/dev/null || true
}

# Sends queued "recovered" emails, at most FROZEN_RECOVERED_PER_RUN per run so
# a backlog can't stretch a run past launchd's 600 s interval (each send is
# capped at SEND_TIMEOUT_SEC). Each file is removed only once its email is
# sent; the rest wait for the next run.
FROZEN_RECOVERED_PER_RUN="${FACTORY_WATCHDOG_RECOVERED_PER_RUN:-2}"
_frozen_send_pending() {
  local pending since alerted subject note sent=0
  for pending in "$FROZEN_RECOVERED_PREFIX"*; do
    [[ -e "$pending" ]] || continue
    ((sent < FROZEN_RECOVERED_PER_RUN)) || break
    sent=$((sent + 1))
    since="" alerted=""
    { read -r since && read -r alerted; } <"$pending" 2>/dev/null || true
    since="${since:-an unknown time}"
    subject="Drafto factory recovered: the watchdog's check runs again (frozen since $since)"
    note=""
    if [[ "$alerted" == "no" ]]; then
      subject="Drafto factory was frozen and has recovered (frozen since $since; the alert could not be sent)"
      note=" The frozen-volume alert for this incident could not be sent at the time."
    fi
    if _send_email "$subject" \
      "The factory watchdog's check finished again at $(_ts), after timing out since $since.$note The factory volume is answering, and ticks resume on their own."; then
      rm -f "$pending" 2>/dev/null || true
    else
      echo "[$(_ts)] tick-watchdog: the recovered email could not be sent; retrying next run" >&2
    fi
  done
}

# Everything that touches the factory volume runs in this child, under the
# timeout below: on a frozen volume even a mkdir can wait indefinitely. The
# subshell execs node, so NODE_PID is node's pid.
{
  { mkdir -p "$(dirname "$WATCHDOG_LOG")"; } 2>/dev/null || true
  exec node "$FACTORY_ROOT/scripts/lib/tick-watchdog.mjs" check \
    --state-file "$WATCHDOG_STATE" \
    --fallback-state-file "$WATCHDOG_FALLBACK_STATE" \
    --log-file "$WATCHDOG_LOG" \
    --stdout-log "$STDOUT_LOG" \
    --to "$ALERT_TO"
} >&2 &
NODE_PID=$!

_waited=0
while kill -0 "$NODE_PID" 2>/dev/null; do
  if ((_waited >= TIMEOUT_SEC)); then
    kill -KILL "$NODE_PID" 2>/dev/null || true
    # A process blocked inside a macOS permission check may not die at once.
    # Give it 5 s, then go on without it rather than wait unbounded.
    for _ in 1 2 3 4 5; do
      kill -0 "$NODE_PID" 2>/dev/null || break
      sleep 1
    done
    _msg="[$(_ts)] tick-watchdog: node check did not finish in ${TIMEOUT_SEC}s and was killed (pid $NODE_PID); node itself may be blocked by a macOS dialog. Check the Mac mini's screen."
    echo "$_msg" >&2
    # Internal-disk bookkeeping and the alert first. The log line goes to the
    # factory volume, which may be what is frozen, so it is written in the
    # background, waited on for at most 5 s, and never holds this run (and
    # with it the self-lock that every later run checks).
    _frozen_timeout
    # Its own stdout/stderr go to /dev/null so an orphaned writer holds none of
    # this run's descriptors open.
    { echo "$_msg" >>"$WATCHDOG_LOG"; } </dev/null >/dev/null 2>&1 &
    LOG_PID=$!
    for _ in 1 2 3 4 5; do
      kill -0 "$LOG_PID" 2>/dev/null || break
      sleep 1
    done
    exit 0
  fi
  sleep 1
  _waited=$((_waited + 1))
done

_rc=0
wait "$NODE_PID" || _rc=$?
# Only a check that completed proves the volume answers: 0 (all fine) or 3 (it
# found a stuck tick). A launch or check error keeps an open incident open.
if [[ "$_rc" == 0 || "$_rc" == 3 ]]; then
  _frozen_close_incident
fi
# Queued recovered emails are about incidents already closed: retried after any
# check that ran, whatever its result.
_frozen_send_pending
case "$_rc" in
  0) ;;
  3) echo "[$(_ts)] tick-watchdog: a factory tick is stuck (details on the line above)" >&2 ;;
  *) echo "[$(_ts)] tick-watchdog: check itself failed (rc=$_rc)" >&2 ;;
esac
exit 0
