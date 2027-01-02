#!/bin/bash
# The production release train's tick runner (ADR-0109).
#
# scripts/factory-agent-loop.sh runs this right after `factory-agent.sh
# --release`. It does nothing unless FACTORY_TRAIN=1. Every decision lives in
# scripts/lib/release-train.mjs: this runner asks it for the next step
# (`release-train.mjs next` → {action, log}) and carries out the steps that
# need a beta build root, which node can't do itself:
#
#   dispatch-candidates  prepare the lane's build root at the cut commit
#                        (ensure_beta_build_root), start the beta lane detached
#                        through dispatch-release.mjs, and the moment its pid
#                        is known hand the root's lock to the lane
#                        (claim_beta_build_root) and keep the started lane in
#                        logs/release-train/pending-dispatch-<lane>.json. Then
#                        report back with `record-dispatch`, and drop the file
#                        once node has answered. The batch stops at the first
#                        lane whose record blocks the train, isn't taken, or
#                        fails. A kept file outlives a record call that failed
#                        and a run that was stopped: the next tick re-takes the
#                        root for the lane while it still runs and records it
#                        before it asks `next` for anything
#                        (reconcile_pending_dispatches). An attempt whose lane
#                        is already running when node hands it out (a run
#                        stopped before it could keep the file) is adopted,
#                        never started a second time. So the train never
#                        dispatches, or resets the root of, a lane that is
#                        still running.
#   store-lane           re-check the command against dispatch-release.mjs
#                        assert-train-lane, prepare the root, keep a receipt in
#                        logs/release-train/pending-store-<id>.json, run the
#                        pnpm store script under run-with-timeout.mjs
#                        (FACTORY_TRAIN_STORE_LANE_TIMEOUT_SEC, default 900),
#                        release the root, report the exit code and the log
#                        with `record-store-lane` (node parses the lane's last
#                        DRAFTO_RESULT line) and drop the receipt. A receipt
#                        left by a failed record call or a stopped run is
#                        recorded before the next run asks `next` for anything
#                        (reconcile_pending_store_receipts), so a lane that
#                        finished is never run again for want of its record. A
#                        lane whose exit code was lost (its run stopped
#                        mid-lane) is recorded as failed (exit 75, LOST_LANE_RC):
#                        node then reads the store's state with a status lane
#                        before it promotes again.
#   draft-texts          have "What's New" drafted (ADR-0132): one claude call
#                        with no tools, no MCP server, no browser, no settings
#                        (so no hooks and no CLAUDE.md), an empty
#                        working folder and an environment of a few named
#                        variables, so it holds no store credential. It gets the
#                        action's input on stdin after
#                        scripts/store-texts-prompt.md. `record-draft` hands its
#                        output to node, which checks every text. Needs no root.
#   continue             a GitHub-only step happened: ask again.
#   null                 nothing to do this tick.
#
# At most ONE root step runs per invocation; after it, `next --no-root 1` lets
# the GitHub-only steps carry on for the remaining passes (FACTORY_TRAIN_NEXT_MAX,
# default 5). A root that is in use (a pre-merge beta building in it) or a build
# volume that isn't mounted only means "next tick": nothing is recorded.
#
# `release-train.sh run-ops` is the operator's emergency path. It runs only the
# store ops they queued (halt-android, pause-apple, resume-apple), one after
# another, through `next --ops-only 1`, and nothing else: no cut, no candidate,
# no rollout step, no promote. Because an operator runs it by hand to stop a
# release, it runs with FACTORY_TRAIN off and while the factory is paused. An op
# whose build root is in use stays queued and waits: the run asks for the next
# op with that root in `--skip-roots`, so the ops for the other root still run,
# and it stops rather than retry an op for a root it already found in use. A
# store lane an earlier run started that still runs defers only its own root's
# ops the same way (its receipt is kept and recorded once it ends); an
# unreadable receipt or a failed record still stops the whole run. When ops may
# remain (waiting for a busy root, or past the FACTORY_TRAIN_NEXT_MAX cap) it
# says so, and the operator runs it again.
#
# The store lanes it can run are exactly assertTrainStoreLane's allowlist: the
# promote / status / rollout / halt / phased-release lanes with pinned
# arguments. The rebuild-and-upload production lanes are refused, by node and
# again here. A tick honours the global factory pause (logs/factory-state.json);
# both modes honour FACTORY_TRAIN_DRY_RUN=1 (a dry run never returns a root step).
#
# Caller contract for scripts/lib/beta-build-root.sh: REPO_ROOT, SCRIPT_DIR,
# LOG_FILE, INSTALL_TIMEOUT_SEC, log, logerr — all defined below.
#
# macOS /bin/bash 3.2 compatible: no ${VAR,,}, no declare -A, no mapfile. No
# errexit: every step checks its own result, and the script always exits 0 so
# a train hiccup never fails the factory tick.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="${1:-tick}"
case "$MODE" in
  tick | run-ops) ;;
  *)
    echo "usage: release-train.sh [run-ops]" >&2
    exit 2
    ;;
esac

# The kill switch. With the train off a tick touches nothing at all. run-ops is
# an operator's explicit command, so it runs either way.
if [[ "$MODE" == "tick" && "${FACTORY_TRAIN:-0}" != "1" ]]; then
  exit 0
fi

export PATH="$HOME/.local/bin:$PATH:/usr/sbin:/sbin"
# The drafting session runs the Mac mini's stable claude copy (ADR-0115).
if [[ -f "$SCRIPT_DIR/lib/claude-stable.sh" ]]; then
  # shellcheck source=lib/claude-stable.sh
  source "$SCRIPT_DIR/lib/claude-stable.sh"
  prefer_stable_claude
fi
export LANG=en_US.UTF-8
export LC_ALL=en_US.UTF-8
# Unattended session marker; interactive-only tools refuse under it.
export DRAFTO_UNATTENDED=1
# Candidate builds are MAIN builds, which the Fastfiles tag. A pre-merge marker
# leaking in from the environment would turn them into untagged test builds.
unset DRAFTO_INTEST_ISSUE DRAFTO_INTEST_PR DRAFTO_INTEST_SHA DRAFTO_RELEASE_ISSUES

umask 077
LOG_DIR="$REPO_ROOT/logs"
TRAIN_LOG_DIR="$LOG_DIR/release-train"
mkdir -p "$TRAIN_LOG_DIR"
LOG_FILE="$LOG_DIR/release-train-$(date +%Y-%m-%d).log"
touch "$LOG_FILE"
chmod 600 "$LOG_FILE" 2>/dev/null || true
find "$LOG_DIR" -maxdepth 1 -type f -name 'release-train-*.log' -mtime +30 -delete 2>/dev/null || true
# Store-lane logs and candidate-lane logs: 30 days; the tiny .exit markers 90,
# well past any lane the train still watches.
find "$TRAIN_LOG_DIR" -maxdepth 1 -type f \( -name 'store-*.log' -o -name 'store-texts-*.json' -o -name 'beta-lane-*.log' \) \
  -mtime +30 -delete 2>/dev/null || true
find "$TRAIN_LOG_DIR" -maxdepth 1 -type f -name 'beta-lane-*.log.exit' -mtime +90 -delete 2>/dev/null || true

log() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG_FILE"; }
# For functions whose stdout the caller captures (ensure_beta_build_root prints
# the build-root path): the log file only.
logerr() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" >>"$LOG_FILE" 2>/dev/null || true; }

# ── Knobs ──
INSTALL_TIMEOUT_SEC="${FACTORY_INSTALL_TIMEOUT_SEC:-600}"
STORE_LANE_TIMEOUT_SEC="${FACTORY_TRAIN_STORE_LANE_TIMEOUT_SEC:-900}"
DRAFT_TIMEOUT_SEC="${FACTORY_TRAIN_DRAFT_TIMEOUT_SEC:-360}"
NEXT_MAX="${FACTORY_TRAIN_NEXT_MAX:-5}"
# Every node call is bounded, so a hung one can't hold the train's lock.
NODE_TIMEOUT_SEC="${FACTORY_TRAIN_NODE_TIMEOUT_SEC:-600}"
for _knob in INSTALL_TIMEOUT_SEC:600 STORE_LANE_TIMEOUT_SEC:900 DRAFT_TIMEOUT_SEC:360 NEXT_MAX:5 NODE_TIMEOUT_SEC:600; do
  _name="${_knob%%:*}"
  _default="${_knob##*:}"
  if ! [[ "${!_name}" =~ ^[1-9][0-9]*$ ]]; then
    log "WARNING: invalid $_name='${!_name}'; defaulting to $_default"
    printf -v "$_name" '%s' "$_default"
  fi
done
unset _knob _name _default

# The exit code a store lane is recorded with when its run stopped before the
# lane finished (EX_TEMPFAIL): a failure, so node checks before it retries.
LOST_LANE_RC=75

TRAIN_CLI="$SCRIPT_DIR/lib/release-train.mjs"
DISPATCH_CLI="$SCRIPT_DIR/lib/dispatch-release.mjs"
STATE_CLI="$SCRIPT_DIR/lib/state-cli.mjs"
TIMEOUT_CLI="$SCRIPT_DIR/lib/run-with-timeout.mjs"
FACTORY_STATE_FILE="$LOG_DIR/factory-state.json"

if ! command -v jq >/dev/null 2>&1; then
  log "ERROR: release train: jq is not installed; skipping"
  exit 0
fi

# ── Single instance ──
# mkdir is atomic. The holder writes its pid into the lock right after it takes
# it, so an empty lock is one another run is taking: never take it over until
# it is a minute old. A holder that died without its EXIT trap (SIGKILL) leaves
# its pid behind: reap the lock when that pid is gone. The reap runs under its
# own mkdir guard and removes the lock only while it still holds the claim this
# run saw, so a run that took the lock meanwhile keeps it; a run removes the
# lock on exit only while it holds its own pid.
LOCK_DIR="$LOG_DIR/release-train.runner.lock"
older_than_a_minute() {
  [[ -n "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null)" ]]
}
lock_pid_now() {
  tr -cd '0-9' 2>/dev/null <"$LOCK_DIR/pid" || true
}
# reap_runner_lock <seen>: remove the lock if it still holds the claim <seen>
# (the pid read from it, or empty for a lock with no pid yet).
reap_runner_lock() {
  local seen="$1" now_pid tries=0
  until mkdir "$LOCK_DIR.reap" 2>/dev/null; do
    tries=$((tries + 1))
    [[ "$tries" -ge 5 ]] && return 1
    if older_than_a_minute "$LOCK_DIR.reap"; then
      # A reaper that died mid-reap.
      rmdir "$LOCK_DIR.reap" 2>/dev/null || true
      continue
    fi
    sleep 1
  done
  now_pid=$(lock_pid_now)
  if [[ "$now_pid" == "$seen" ]] && { [[ -n "$seen" ]] || older_than_a_minute "$LOCK_DIR"; }; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
  rmdir "$LOCK_DIR.reap" 2>/dev/null || true
  return 0
}
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  _holder=$(lock_pid_now)
  if [[ -z "$_holder" ]] && ! older_than_a_minute "$LOCK_DIR"; then
    log "release train: another run is taking the lock; exiting"
    exit 0
  fi
  if [[ -n "$_holder" ]] && kill -0 "$_holder" 2>/dev/null; then
    log "release train: another run is in progress (pid $_holder); exiting"
    exit 0
  fi
  reap_runner_lock "$_holder" || true
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    log "release train: lost the lock race; exiting"
    exit 0
  fi
fi
echo "$$" >"$LOCK_DIR/pid"

# Roots this run prepared. On ANY exit, drop our claim on each (a no-op for a
# root a live lane holds, so this is always safe).
PREPARED=""
cleanup() {
  local lane
  for lane in $PREPARED; do
    release_beta_build_root "$lane" 2>/dev/null || true
  done
  # Only our own lock: never one another run took after ours was reaped.
  if [[ "$(lock_pid_now)" == "$$" ]]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ── The global factory pause ── (a tick only; run-ops is the operator's own stop)
if [[ "$MODE" == "tick" ]] \
    && node "$STATE_CLI" 'factory:paused?' --state-file "$FACTORY_STATE_FILE" 2>>"$LOG_FILE"; then
  log "release train: the factory is paused; skipping"
  exit 0
fi
if [[ "$MODE" == "run-ops" ]]; then
  log "release train: run-ops: running the queued halts and phased-release ops"
fi

# shellcheck source=lib/beta-build-root.sh
source "$SCRIPT_DIR/lib/beta-build-root.sh"

train_node() {
  node "$TIMEOUT_CLI" "$NODE_TIMEOUT_SEC" node "$TRAIN_CLI" "$@"
}

# Log node's own log lines (the JSON's `log` array).
log_lines() {
  local line
  [[ -n "${1:-}" ]] || return 0
  while IFS= read -r line; do
    [[ -n "$line" ]] && log "release train: $line"
  done < <(jq -r '.log[]? // empty' <<<"$1" 2>/dev/null || true)
  return 0
}

# Is it a good moment to prepare a root? Like the nightly runner: never conjure
# multi-GB roots on the internal disk because the build volume is unmounted,
# unless both roots were pointed somewhere explicitly. Re-derive the default
# roots now, so they are the very paths the factory's plist pins.
roots_available() {
  if [[ -z "${DRAFTO_BETA_MOBILE_ROOT:-}" || -z "${DRAFTO_DESKTOP_BUILD_ROOT:-}" ]] \
      && ! build_volume_mounted; then
    log "release train: build volume $BETA_BUILDS_VOLUME_DIR is not mounted; the root step waits for the next tick"
    return 1
  fi
  resolve_beta_build_roots
  return 0
}

# ── Candidate lanes ──

# Drop <lane> from PREPARED: its root belongs to the lane building in it now.
unprepare() {
  local l out=""
  for l in $PREPARED; do
    [[ "$l" == "$1" ]] || out="$out $l"
  done
  PREPARED="$out"
}

# Is this process the candidate lane that writes <exit path>?
# dispatch-release.mjs starts each lane as the leader of its own session,
# running `sh -c "umask 022; <cmd>; echo $? > '<exit path>'"`; only that
# process leads its process group with that command line (an operator's
# `tail` of the log names the path too, but not this way).
# $1 pid, $2 pgid, $3 command line, $4 exit path.
is_lane_process() {
  [[ "$1" =~ ^[0-9]+$ && "$1" == "$2" && "$3" == *"sh -c umask 022; "* \
    && "$3" == *"echo \$? > '$4'" ]]
}

# The pid of the running candidate lane that writes <exit path>, or nothing.
running_lane_pid() {
  local exitp="$1" table pid pgid cmd
  table=$(ps -A -ww -o pid= -o pgid= -o command= 2>/dev/null) || return 0
  while read -r pid pgid cmd; do
    if is_lane_process "$pid" "$pgid" "$cmd" "$exitp"; then
      printf '%s\n' "$pid"
      return 0
    fi
  done <<<"$table"
  return 0
}

# Is <pid> still the candidate lane that writes <exit path>? A recycled pid
# isn't.
lane_still_running() {
  local pid="$1" exitp="$2" line pgid cmd
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  line=$(ps -ww -o pgid= -o command= -p "$pid" 2>/dev/null) || return 1
  read -r pgid cmd <<<"$line"
  is_lane_process "$pid" "$pgid" "$cmd" "$exitp"
}

# Hold <lane>'s build root for its running lane <pid>. A run stopped before it
# handed the root over left the lock with its own dead pid, or none, and any
# scheduler would then reset the root under the build. The lock is taken with
# the lib's atomic _beta_root_lock, so a root another live process holds is
# never taken from it.
retake_root_for_lane() {
  local lane="$1" pid="$2" root holder=""
  case "$lane" in
    mobile) root="$BETA_MOBILE_ROOT" ;;
    desktop) root="$BETA_DESKTOP_ROOT" ;;
    *) return 1 ;;
  esac
  if [[ -f "$root.lock" ]]; then
    holder=$(tr -cd '0-9' <"$root.lock" 2>/dev/null || true)
  fi
  [[ "$holder" == "$pid" ]] && return 0
  if ! _beta_root_lock "$lane" "$root"; then
    log "ERROR: release train: the $lane build root is held by pid ${holder:-?} while the $lane candidate lane (pid $pid) builds in it; check both"
    return 1
  fi
  claim_beta_build_root "$lane" "$pid"
  log "release train: the $lane build root is held for its running candidate lane (pid $pid) again"
  return 0
}

run_dispatch() {
  local out="$1" sha lane key root dout pid rec exitp adopted kept
  sha=$(jq -r '.action.sha // empty' <<<"$out" 2>/dev/null || echo "")
  if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    log "ERROR: release train: dispatch-candidates without a commit sha; skipping"
    return 0
  fi
  roots_available || return 0
  for lane in $(jq -r '.action.lanes[]? // empty' <<<"$out" 2>/dev/null || true); do
    case "$lane" in
      mobile|desktop) ;;
      *) log "ERROR: release train: unknown candidate lane '$lane'"; continue ;;
    esac
    key=$(jq -r --arg l "$lane" '.action.logKeys[$l] // empty' <<<"$out" 2>/dev/null || echo "")
    if ! [[ "$key" =~ ^[A-Za-z0-9._-]+$ ]]; then
      log "ERROR: release train: no usable log key for the $lane lane; skipping it"
      continue
    fi
    # The lane's exit file, as dispatch-release.mjs names it for this key.
    exitp="$TRAIN_LOG_DIR/beta-lane-$lane-$key.log.exit"
    adopted=0
    pid=$(running_lane_pid "$exitp")
    if [[ -n "$pid" ]]; then
      # This very attempt is already building: a run was stopped after it
      # started the lane and before it kept the lane's pid. Preparing the root
      # would reset it under that build, and dispatching would build and
      # upload the candidate twice, so the running lane is adopted instead.
      adopted=1
      log "release train: the $lane candidate lane of this attempt is already running (pid $pid) but was never recorded; adopting it instead of starting it again"
      retake_root_for_lane "$lane" "$pid" || true
      dout=$(jq -cn --arg id "$lane" --argjson pid "$pid" --arg exitp "$exitp" \
        '{dispatched: [{id: $id, pid: $pid, logPath: ($exitp | rtrimstr(".exit")), exitPath: $exitp}], failed: [], skipped: []}')
    else
      root=$(ensure_beta_build_root "$lane" "$sha") || root=""
      if [[ -z "$root" ]]; then
        log "release train: the $lane build root is in use or could not be prepared (see $LOG_FILE); the candidate lane waits for the next tick"
        continue
      fi
      PREPARED="$PREPARED $lane"
      dout=$(node "$DISPATCH_CLI" dispatch --platforms "$lane" \
        --repo-root "$BETA_MOBILE_ROOT" --desktop-root "$BETA_DESKTOP_ROOT" \
        --log-dir "$TRAIN_LOG_DIR" --log-key "$key" 2>>"$LOG_FILE") || dout=""
      pid=$(jq -r '.dispatched[0].pid // empty' <<<"$dout" 2>/dev/null || echo "")
      if [[ "$pid" =~ ^[0-9]+$ ]]; then
        # The lane is building from here on: hand it the root before anything
        # else, so a stopped run can't release the root under it.
        claim_beta_build_root "$lane" "$pid"
        unprepare "$lane"
      else
        pid=""
        release_beta_build_root "$lane"
        log "release train: the $lane candidate lane did not start"
        if [[ -z "$dout" ]]; then
          dout="{\"dispatched\":[],\"failed\":[{\"id\":\"$lane\",\"reason\":\"the dispatcher failed; see the release-train log\"}],\"skipped\":[]}"
        fi
      fi
    fi
    # A started lane is on disk before the record call, so a record that fails
    # or a run stopped from here on still leaves the next tick the lane to
    # record (reconcile_pending_dispatches).
    kept=0
    if [[ -n "$pid" ]] && save_pending_dispatch "$lane" "$sha" "$dout" "$pid"; then
      kept=1
    fi
    if [[ -n "$pid" && "$adopted" -eq 0 ]]; then
      log "release train: dispatched the $lane candidate lane (pid $pid) at ${sha:0:12}"
    fi
    # Every later lane waits on this one's record. A lane started past a
    # blocked train (or past a record that never landed) runs with no pid in
    # the train, which would dispatch it a second time once its root frees.
    if ! rec=$(train_node record-dispatch --lane "$lane" --sha "$sha" --json "$dout" 2>>"$LOG_FILE") \
        || [[ -z "$rec" ]]; then
      if [[ -n "$pid" && "$kept" -eq 1 ]]; then
        log "ERROR: release train: could not record the $lane dispatch (see $LOG_FILE); the $lane lane (pid $pid) is kept in $(pending_dispatch_file "$lane"), which the next tick records before anything else; dispatching no further lanes this run"
      elif [[ -n "$pid" ]]; then
        log "ERROR: release train: could not record the $lane dispatch (see $LOG_FILE) and could not keep it either; check the $lane lane (pid $pid) before the train dispatches $lane again; dispatching no further lanes this run"
      else
        log "ERROR: release train: could not record the $lane dispatch (see $LOG_FILE); dispatching no further lanes this run"
      fi
      STOP_RUN=1
      return 0
    fi
    # Node has answered, so the kept dispatch has done its job.
    rm -f "$(pending_dispatch_file "$lane")"
    log_lines "$rec"
    if ! jq -e '.recorded == true and (.blocked // false) == false' <<<"$rec" >/dev/null 2>&1; then
      if [[ -n "$pid" ]]; then
        log "ERROR: release train: the train did not take the $lane dispatch; pid $pid runs untracked (log $(jq -r '.dispatched[0].logPath // "unknown"' <<<"$dout" 2>/dev/null)); check it before any retry"
      fi
      log "release train: the $lane dispatch blocked the train or was not recorded; dispatching no further lanes this run"
      return 0
    fi
  done
  return 0
}

# Where a started lane's dispatch waits until the train has recorded it.
pending_dispatch_file() { printf '%s/pending-dispatch-%s.json' "$TRAIN_LOG_DIR" "$1"; }

save_pending_dispatch() {
  local lane="$1" sha="$2" dout="$3" pid="$4" f tmp
  f=$(pending_dispatch_file "$lane")
  tmp="$f.tmp.$$"
  if jq -cn --arg lane "$lane" --arg sha "$sha" --argjson dispatch "$dout" \
      '{lane: $lane, sha: $sha, dispatch: $dispatch}' >"$tmp" 2>>"$LOG_FILE" \
      && mv -f "$tmp" "$f"; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null || true
  log "ERROR: release train: could not keep the $lane dispatch (pid $pid) in $f"
  return 1
}

# Record every kept dispatch (save_pending_dispatch) before the tick asks
# `next` for anything. Returns 1 while one is still unrecorded: the tick then
# does nothing else, so the train can't dispatch that lane a second time.
reconcile_pending_dispatches() {
  local lane f sha dout pid exitp status rec waiting=0
  for lane in mobile desktop; do
    f=$(pending_dispatch_file "$lane")
    [[ -f "$f" ]] || continue
    sha=$(jq -r '.sha // empty' "$f" 2>/dev/null || echo "")
    dout=$(jq -c '.dispatch // empty' "$f" 2>/dev/null || echo "")
    pid=$(jq -r '.dispatch.dispatched[0].pid // empty' "$f" 2>/dev/null || echo "")
    exitp=$(jq -r '.dispatch.dispatched[0].exitPath // empty' "$f" 2>/dev/null || echo "")
    if ! [[ "$sha" =~ ^[0-9a-f]{40}$ && "$pid" =~ ^[0-9]+$ && -n "$dout" && -n "$exitp" ]]; then
      log "ERROR: release train: unreadable pending $lane dispatch $f; the train waits until an operator records or removes it"
      waiting=1
      continue
    fi
    # A run stopped between starting the lane and handing it the root left
    # the root free under the build: hold it for the lane again first.
    if lane_still_running "$pid" "$exitp"; then
      retake_root_for_lane "$lane" "$pid" || true
    fi
    # The failed call may have saved the record before it died: replaying it
    # then would count a second attempt.
    if ! status=$(train_node status 2>>"$LOG_FILE"); then
      log "ERROR: release train: could not read the train state to reconcile the $lane dispatch (pid $pid); the train waits"
      waiting=1
      continue
    fi
    if jq -e --arg l "$lane" --argjson pid "$pid" --arg ex "$exitp" \
        '.train.lanes[$l].pid == $pid and .train.lanes[$l].exitPath == $ex' <<<"$status" >/dev/null 2>&1; then
      rm -f "$f"
      log "release train: the $lane dispatch (pid $pid) was recorded after all"
      continue
    fi
    if ! rec=$(train_node record-dispatch --lane "$lane" --sha "$sha" --json "$dout" 2>>"$LOG_FILE") \
        || [[ -z "$rec" ]]; then
      log "ERROR: release train: still could not record the $lane dispatch (pid $pid; see $LOG_FILE); the train waits"
      waiting=1
      continue
    fi
    log_lines "$rec"
    rm -f "$f"
    if jq -e '.recorded == true' <<<"$rec" >/dev/null 2>&1; then
      log "release train: recorded the $lane dispatch (pid $pid) a tick late"
    else
      log "ERROR: release train: the train did not take the late $lane dispatch record; pid $pid runs untracked (log $(jq -r '.dispatched[0].logPath // "unknown"' <<<"$dout" 2>/dev/null)); check it before any retry"
    fi
  done
  return "$waiting"
}

# ── Store lanes ──

# Where a store lane's receipt waits until the train has recorded its result.
# $1 action id (falls back to <platform>-<op>), $2 platform, $3 op.
pending_store_file() {
  local key="${1:-$2-$3}"
  printf '%s/pending-store-%s.json' "$TRAIN_LOG_DIR" "${key//[!A-Za-z0-9._-]/_}"
}

# The part of the train state that recording action <id>'s result changes. A
# receipt carries it from before its lane ran: when the state no longer
# matches, the record landed after all (its call failed after node saved it),
# and replaying it would count the result twice.
STORE_SCOPE_JQ='
  def rollout($vc): [.rollouts[]? | select((.versionCode | tostring) == $vc)] | first;
  if ($id | startswith("halt:")) then rollout($id[5:])
  elif ($id | startswith("rollout:")) then rollout($id | split(":")[1])
  elif ($id | startswith("op:")) then [.ops[]? | select((.id | tostring) == $id[3:])] | first
  elif ($id | startswith("train:")) then
    {issue: .train.issue, state: .train.state, store: .train.stores[$platform]}
    + ({texts: .train.texts.reads[$platform], held: .train.textsHeld[$platform]}
       | with_entries(select(.value != null)))
  else {train: .train, rollouts: .rollouts, ops: .ops}
  end'

# Action <id>'s scope in the train state now (STORE_SCOPE_JQ), compact JSON.
store_scope_now() {
  local id="$1" platform="$2" status
  status=$(train_node status 2>>"$LOG_FILE") || return 1
  jq -c --arg id "$id" --arg platform "$platform" "$STORE_SCOPE_JQ" <<<"$status" 2>>"$LOG_FILE"
}

# Write a receipt atomically. An empty lane pid or rc is written as null.
# $1 file, $2 id, $3 op, $4 platform, $5 command line, $6 lane log,
# $7 scope before the lane (JSON), $8 lane pid, $9 rc.
write_store_receipt() {
  local f="$1" tmp
  tmp="$f.tmp.$$"
  if jq -cn --arg id "$2" --arg op "$3" --arg platform "$4" --arg command "$5" \
      --arg log "$6" --argjson before "$7" --arg pid "$8" --arg rc "$9" \
      '{id: $id, op: $op, platform: $platform, command: $command, log: $log, before: $before,
        lanePid: (if $pid == "" then null else ($pid | tonumber) end),
        rc: (if $rc == "" then null else ($rc | tonumber) end)}' >"$tmp" 2>>"$LOG_FILE" \
      && mv -f "$tmp" "$f"; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null || true
  return 1
}

# Is <pid> still the store lane <command line> a run started? The lane's
# subshell execs run-with-timeout.mjs, which lives as long as the lane. A
# recycled pid isn't it.
store_lane_running() {
  local pid="$1" cmdline="$2" cmd
  [[ "$pid" =~ ^[0-9]+$ && -n "$cmdline" ]] || return 1
  cmd=$(ps -ww -o command= -p "$pid" 2>/dev/null) || return 1
  [[ "$cmd" == *"run-with-timeout.mjs "* && "$cmd" == *" $cmdline" ]]
}

# Record every store-lane result an earlier run kept (run_store_lane) before
# this run asks `next` for anything, so a lane that already ran is never run
# again because its record was lost. Returns 1 while one is still unrecorded
# for any other reason than a lane that is still running (unreadable, or its
# record failed): the run then does nothing else. Returns 2 when only lanes an
# earlier run started, still running, wait; their build roots (mobile,
# desktop) are in LIVE_RECEIPT_ROOTS, comma-separated, so run-ops can run the
# ops for the other root.
LIVE_RECEIPT_ROOTS=""
reconcile_pending_store_receipts() {
  local f id op platform cmdline rc lane_log lane_pid before now rec waiting=0 live=0 _r
  local -a rec_args
  for f in "$TRAIN_LOG_DIR"/pending-store-*.json; do
    [[ -f "$f" ]] || continue
    id=$(jq -r '.id // empty' "$f" 2>/dev/null || echo "")
    op=$(jq -r '.op // empty' "$f" 2>/dev/null || echo "")
    platform=$(jq -r '.platform // empty' "$f" 2>/dev/null || echo "")
    cmdline=$(jq -r '.command // empty' "$f" 2>/dev/null || echo "")
    rc=$(jq -r '.rc // empty' "$f" 2>/dev/null || echo "")
    lane_log=$(jq -r '.log // empty' "$f" 2>/dev/null || echo "")
    lane_pid=$(jq -r '.lanePid // empty' "$f" 2>/dev/null || echo "")
    before=$(jq -c 'if has("before") then .before else error("no scope") end' "$f" 2>/dev/null || echo "")
    if [[ -z "$id" || -z "$before" ]] || ! [[ "$op" =~ ^[a-z]+$ ]] \
        || ! [[ "$platform" =~ ^(ios|android|macos)$ ]] \
        || ! [[ -z "$rc" || "$rc" =~ ^[0-9]+$ ]]; then
      log "ERROR: release train: unreadable store-lane receipt $f; the train waits until an operator records or removes it"
      waiting=1
      continue
    fi
    if [[ -z "$rc" ]]; then
      if store_lane_running "$lane_pid" "$cmdline"; then
        log "release train: the $platform $op lane ($id, pid $lane_pid) an earlier run started is still running; the train waits for it"
        live=1
        _r=mobile
        [[ "$platform" == macos ]] && _r=desktop
        if [[ ",$LIVE_RECEIPT_ROOTS," != *",$_r,"* ]]; then
          LIVE_RECEIPT_ROOTS="${LIVE_RECEIPT_ROOTS:+$LIVE_RECEIPT_ROOTS,}$_r"
        fi
        continue
      fi
      rc="$LOST_LANE_RC"
      log "release train: the $platform $op lane ($id) never reported: its run stopped before the lane finished; recording it as failed (exit $rc), so node decides what runs next (a promote is checked against the store before it runs again)"
    fi
    if ! now=$(store_scope_now "$id" "$platform") || [[ -z "$now" ]]; then
      log "ERROR: release train: could not read the train state to reconcile the $id result; the train waits"
      waiting=1
      continue
    fi
    if ! jq -en --argjson a "$before" --argjson b "$now" '$a == $b' >/dev/null 2>&1; then
      rm -f "$f"
      log "release train: the train's state for $id changed since its lane ran (its result was recorded after all, or the train moved on); dropped its receipt"
      continue
    fi
    rec_args=(record-store-lane --op "$op" --platform "$platform" --rc "$rc" --id "$id")
    if [[ -n "$lane_log" ]]; then rec_args+=(--log "$lane_log"); fi
    if ! rec=$(train_node "${rec_args[@]}" 2>>"$LOG_FILE") || [[ -z "$rec" ]]; then
      log "ERROR: release train: still could not record the $id result (see $LOG_FILE); the train waits"
      waiting=1
      continue
    fi
    log_lines "$rec"
    rm -f "$f"
    log "release train: recorded the $id result a run late"
  done
  [[ $waiting -eq 1 ]] && return 1
  [[ $live -eq 1 ]] && return 2
  return 0
}

# Runs one store-lane action. Returns 0 once the action is dealt with (run and
# recorded or kept, refused, or malformed), 2 when its build root is in use and
# 3 when the build volume isn't mounted: those two wait, unrecorded, for a later
# run. A result that could not be recorded sets STOP_RUN.
run_store_lane() {
  local out="$1" id op platform root sha cwd a rc lane_log root_dir rec cmdline receipt before lane_pid
  local -a args=()
  id=$(jq -r '.action.id // empty' <<<"$out" 2>/dev/null || echo "")
  op=$(jq -r '.action.op // empty' <<<"$out" 2>/dev/null || echo "")
  platform=$(jq -r '.action.platform // empty' <<<"$out" 2>/dev/null || echo "")
  root=$(jq -r '.action.root // empty' <<<"$out" 2>/dev/null || echo "")
  sha=$(jq -r '.action.sha // empty' <<<"$out" 2>/dev/null || echo "")
  cwd=$(jq -r '.action.cwd // empty' <<<"$out" 2>/dev/null || echo "")
  while IFS= read -r a; do
    args+=("$a")
  done < <(jq -r '.action.args[]? // empty' <<<"$out" 2>/dev/null || true)

  case "$root" in
    mobile|desktop) ;;
    *) log "ERROR: release train: store lane with unknown root '$root'; skipping"; return 0 ;;
  esac
  if [[ "$cwd" != "apps/$root" ]] || ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]] \
      || ! [[ "$op" =~ ^[a-z]+$ ]] || ! [[ "$platform" =~ ^(ios|android|macos)$ ]] \
      || [[ ${#args[@]} -eq 0 ]]; then
    log "ERROR: release train: malformed store-lane action; skipping"
    return 0
  fi
  cmdline="pnpm ${args[*]}"
  receipt=$(pending_store_file "$id" "$platform" "$op")
  local bad=0
  for a in "${args[@]}"; do
    if [[ -z "$a" || "$a" =~ [[:space:]] ]]; then bad=1; fi
  done
  # The second check, before any root is touched: the exact allowlist. The
  # command checked is the one that runs: pnpm with these very arguments.
  if [[ "$bad" -eq 1 ]] \
      || ! node "$DISPATCH_CLI" assert-train-lane --cwd "$cwd" --command "$cmdline" >>"$LOG_FILE" 2>&1; then
    log "ERROR: release train: refusing store lane '$cmdline' in $cwd: assert-train-lane rejected it"
    before=$(store_scope_now "$id" "$platform") || before=""
    if ! rec=$(train_node record-store-lane --op "$op" --platform "$platform" --rc 126 --id "$id" 2>>"$LOG_FILE") \
        || [[ -z "$rec" ]]; then
      if [[ -n "$before" ]] \
          && write_store_receipt "$receipt" "$id" "$op" "$platform" "$cmdline" "" "$before" "" 126; then
        log "ERROR: release train: could not record the refused lane; kept it in $receipt, which the next run records before anything else"
      else
        log "ERROR: release train: could not record the refused lane"
      fi
      STOP_RUN=1
      return 0
    fi
    log_lines "$rec"
    return 0
  fi
  roots_available || return 3
  root_dir=$(ensure_beta_build_root "$root" "$sha") || root_dir=""
  if [[ -z "$root_dir" ]]; then
    log "release train: the $root build root is in use or could not be prepared (see $LOG_FILE); '$cmdline' waits for the next tick"
    return 2
  fi
  PREPARED="$PREPARED $root"
  lane_log="$TRAIN_LOG_DIR/store-$platform-$op-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
  # The receipt is on disk before the lane can change anything in a store: a
  # result whose record is lost, from here on, is recorded by the next run
  # instead of the lane running a second time.
  if ! before=$(store_scope_now "$id" "$platform") || [[ -z "$before" ]] \
      || ! write_store_receipt "$receipt" "$id" "$op" "$platform" "$cmdline" "$lane_log" "$before" "" ""; then
    release_beta_build_root "$root"
    log "ERROR: release train: could not keep a receipt for '$cmdline' (see $LOG_FILE); not running it without one"
    STOP_RUN=1
    return 0
  fi
  log "release train: running '$cmdline' in $root_dir/$cwd at ${sha:0:12} (cap ${STORE_LANE_TIMEOUT_SEC}s); log $lane_log"
  ( cd "$root_dir/$cwd" && export DRAFTO_STORE_TEXTS_DIR="$TRAIN_LOG_DIR" \
      && exec node "$TIMEOUT_CLI" "$STORE_LANE_TIMEOUT_SEC" pnpm "${args[@]}" ) \
    >"$lane_log" 2>&1 &
  lane_pid=$!
  # The root is the lane's while it runs, even if this run is stopped.
  claim_beta_build_root "$root" "$lane_pid"
  write_store_receipt "$receipt" "$id" "$op" "$platform" "$cmdline" "$lane_log" "$before" "$lane_pid" "" \
    || logerr "WARNING: could not add the lane's pid to $receipt"
  rc=0
  wait "$lane_pid" || rc=$?
  write_store_receipt "$receipt" "$id" "$op" "$platform" "$cmdline" "$lane_log" "$before" "$lane_pid" "$rc" \
    || logerr "WARNING: could not add the lane's exit code to $receipt"
  release_beta_build_root "$root"
  log "release train: '$cmdline' exited $rc"
  if ! rec=$(train_node record-store-lane --op "$op" --platform "$platform" --rc "$rc" \
      --log "$lane_log" --id "$id" 2>>"$LOG_FILE") || [[ -z "$rec" ]]; then
    log "ERROR: release train: could not record the '$cmdline' result (see $LOG_FILE); kept it in $receipt, which the next run records before anything else"
    STOP_RUN=1
    return 0
  fi
  rm -f "$receipt"
  log_lines "$rec"
  return 0
}

# ── The "What's New" draft ──

# Runs one draft-texts action and records its output. The card texts in the
# input are data from GitHub, so the session can do nothing but print: no tools,
# no MCP server, an empty folder, and only the variables named here.
run_draft_texts() {
  local out="$1" key input work rc=0 rec
  key=$(jq -r '.action.key // empty' <<<"$out" 2>/dev/null || echo "")
  input=$(jq -c '.action.input // empty' <<<"$out" 2>/dev/null || echo "")
  if ! [[ "$key" =~ ^[0-9a-f]{16}$ ]] || [[ -z "$input" ]]; then
    log "ERROR: release train: malformed draft-texts action; stopping"
    return 1
  fi
  work=$(mktemp -d -t release-train-draft.XXXXXX) || return 1
  mkdir "$work/cwd"
  { cat "$SCRIPT_DIR/store-texts-prompt.md"; printf '\n\n## Input\n\n```json\n%s\n```\n' "$input"; } >"$work/in.md"
  log "release train: drafting What's New (model ${FACTORY_MODEL:-opus[1m]}, cap ${DRAFT_TIMEOUT_SEC}s)"
  ( cd "$work/cwd" && exec env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" LOGNAME="${LOGNAME:-}" \
      TMPDIR="${TMPDIR:-/tmp}" LANG="$LANG" LC_ALL="$LC_ALL" DRAFTO_UNATTENDED=1 DISABLE_AUTOUPDATER=1 \
      CLAUDE_CALL_TIMEOUT_SEC="$DRAFT_TIMEOUT_SEC" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p --no-chrome --strict-mcp-config --tools "" --setting-sources "" \
      --model "${FACTORY_MODEL:-opus[1m]}" ) <"$work/in.md" >"$work/out.txt" 2>>"$LOG_FILE" || rc=$?
  rec=$(train_node record-draft --key "$key" --rc "$rc" --file "$work/out.txt" 2>>"$LOG_FILE") || rec=""
  rm -rf "$work"
  if [[ -z "$rec" ]]; then
    log "ERROR: release train: could not record the draft (see $LOG_FILE); the next run drafts it again"
    return 1
  fi
  log_lines "$rec"
}

# ── The loop ──
# Every run first records what an earlier one left unrecorded. A tick records
# the kept candidate dispatches; run-ops doesn't (its `next --ops-only 1` never
# dispatches, and an operator's halt must not wait on the candidates'
# bookkeeping). Both record the kept store-lane results: the op or halt whose
# result was lost would otherwise run again.
STOP_RUN=0
# run-ops: the roots (comma-separated) whose op this run found in use, or that
# a lane an earlier run started still runs in.
DEFERRED_ROOTS=""
if [[ "$MODE" == "tick" ]] && ! reconcile_pending_dispatches; then
  log "release train: a candidate dispatch is still unrecorded; this tick does nothing else"
  exit 0
fi
receipts_rc=0
reconcile_pending_store_receipts || receipts_rc=$?
if [[ "$receipts_rc" -eq 2 && "$MODE" == "run-ops" ]]; then
  # Only still-running lanes wait: their roots' ops stay queued, and an
  # operator's halt for the other root still runs now.
  DEFERRED_ROOTS="$LIVE_RECEIPT_ROOTS"
  log "release train: run-ops: a lane an earlier run started still runs in the ${DEFERRED_ROOTS//,/ and } build root; running the ops for the other root only"
elif [[ "$receipts_rc" -ne 0 ]]; then
  log "release train: a store-lane result is still unrecorded; this run does nothing else"
  exit 0
fi
no_root=0
pass=0
# Why the loop ended: drained (nothing to do), stopped (a lane's result is
# unrecorded, or the roots aren't there), error; empty when it hit the cap.
ended=""
while [[ "$pass" -lt "$NEXT_MAX" ]]; do
  # A tick re-checks the factory pause before every \`next\` after the first:
  # a store lane or a root install can run for many minutes, and the operator
  # may pause meanwhile to turn the train off. Every \`next\` starts with the
  # drift check, which would turn auto-assignment off again after unstage-web
  # turned it on (runbook "Turning the train off").
  if [[ "$MODE" == "tick" && "$pass" -gt 0 ]] \
      && node "$STATE_CLI" 'factory:paused?' --state-file "$FACTORY_STATE_FILE" 2>>"$LOG_FILE"; then
    log "release train: the factory was paused mid-run; stopping"
    ended=stopped
    break
  fi
  pass=$((pass + 1))
  next_ok=1
  if [[ "$MODE" == "run-ops" && -n "$DEFERRED_ROOTS" ]]; then
    out=$(train_node next --ops-only 1 --skip-roots "$DEFERRED_ROOTS" 2>>"$LOG_FILE") || next_ok=0
  elif [[ "$MODE" == "run-ops" ]]; then
    out=$(train_node next --ops-only 1 2>>"$LOG_FILE") || next_ok=0
  else
    out=$(train_node next --no-root "$no_root" 2>>"$LOG_FILE") || next_ok=0
  fi
  if [[ "$next_ok" -eq 0 ]]; then
    log "ERROR: release train: \`release-train.mjs next\` failed (see $LOG_FILE)"
    ended=error
    break
  fi
  log_lines "$out"
  atype=$(jq -r '.action.type // empty' <<<"$out" 2>/dev/null || echo "")
  case "$atype" in
    "")
      ended=drained
      break
      ;;
    continue)
      ;;
    draft-texts)
      if [[ "$MODE" == "run-ops" ]] || ! run_draft_texts "$out"; then
        ended=error
        break
      fi
      ;;
    dispatch-candidates|store-lane)
      if [[ "$MODE" == "run-ops" ]]; then
        # Queued ops run one after another; anything but a store lane is not
        # an op, whatever node says.
        if [[ "$atype" != "store-lane" ]]; then
          log "ERROR: release train: run-ops got a $atype step; stopping"
          ended=error
          break
        fi
        aroot=$(jq -r '.action.root // empty' <<<"$out" 2>/dev/null || echo "")
        if [[ -n "$aroot" && ",$DEFERRED_ROOTS," == *",$aroot,"* ]]; then
          # An op for a root this run already found in use: it would only
          # wait again, so stop instead of spending the passes on it.
          log "release train: run-ops: '$(jq -r '.action.id // "?"' <<<"$out" 2>/dev/null)' needs the $aroot build root too, which is in use; stopping"
          ended=stopped
          break
        fi
        lane_rc=0
        run_store_lane "$out" || lane_rc=$?
        if [[ "$STOP_RUN" -eq 1 ]]; then
          log "release train: run-ops: stopping; the next run records the unrecorded result before it runs anything"
          ended=stopped
          break
        fi
        if [[ "$lane_rc" -eq 3 ]]; then
          log "release train: run-ops: the build volume isn't mounted, so no queued op can run; mount it and run \`/bin/bash scripts/release-train.sh run-ops\` again"
          ended=stopped
          break
        fi
        if [[ "$lane_rc" -eq 2 ]]; then
          # Still queued; the next pass asks for an op for the other root.
          DEFERRED_ROOTS="${DEFERRED_ROOTS:+$DEFERRED_ROOTS,}$aroot"
        fi
        continue
      fi
      if [[ "$no_root" -eq 1 ]]; then
        # node was told no root steps this pass; never run a second one.
        log "ERROR: release train: a second root step ($atype) in one run; stopping"
        ended=error
        break
      fi
      if [[ "$atype" == "dispatch-candidates" ]]; then
        run_dispatch "$out"
      else
        run_store_lane "$out" || true
      fi
      no_root=1
      if [[ "$STOP_RUN" -eq 1 ]]; then
        # A started lane or a finished store lane the train doesn't know
        # about yet: no further step until the next run has recorded it.
        log "release train: stopping this run until the unrecorded result is recorded"
        ended=stopped
        break
      fi
      ;;
    *)
      log "ERROR: release train: unknown action '$atype'; stopping"
      ended=error
      break
      ;;
  esac
done

# run-ops is run by hand, often with the train off, so no tick picks up what
# it left: say so whenever queued ops may remain.
if [[ "$MODE" == "run-ops" ]]; then
  if [[ -n "$DEFERRED_ROOTS" ]]; then
    log "release train: run-ops: the ops for the ${DEFERRED_ROOTS//,/ and } build root stay queued while it is in use (a beta building in it?); run \`/bin/bash scripts/release-train.sh run-ops\` again once it is free"
  fi
  if [[ -z "$ended" ]]; then
    log "release train: run-ops stopped after $NEXT_MAX pass(es) (FACTORY_TRAIN_NEXT_MAX); queued halts or phased-release ops may remain: run \`/bin/bash scripts/release-train.sh run-ops\` again"
  fi
fi

exit 0
