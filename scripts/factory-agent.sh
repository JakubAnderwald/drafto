#!/bin/bash
# Drafto dark-factory agent — launchd entrypoint.
#
# Modeled on scripts/support-agent.sh. Modes:
#
#   --plan       Read Status=Ready items, validate spec, invoke Claude to
#                propose a plan, advance card to Plan Review (or Blocked).
#                Works in every phase. Phase A's only meaningful mode. Also
#                replans Plan Review cards on new operator comments, and keeps
#                the factory-oversize label in step with each plan's size
#                estimate (ADR-0083). An operator's `/split` comment files the
#                plan's Proposed split as sub-cards instead (ADR-0104).
#
#   --implement  Pick up Status=In Progress items. Phase A: post a stub
#                "phase=A; implementation skipped" comment per card and
#                stop. Phase B+: claim a worktree slot, create the worktree
#                from origin/main, invoke Claude against the approved plan,
#                run the parity post-check on the opened PR, advance to
#                In Review. The slot + worktree persist for --watch.
#
#   --watch      In Review → (Testing →) In Test. For each open factory PR:
#                poll CI and unresolved review comments; when something is
#                failing, resume the worktree and invoke Claude
#                (factory-watch-prompt) to push a fix; when CI is green, the
#                branch is up to date with main (ADR-0070) AND a Vercel
#                preview is reachable, advance the card to In Test and
#                post the test scenario. With FACTORY_VERIFY=1 the card stops
#                in Testing first (pre-In-Test verification, ADR-0053): the
#                Testing sweep works its verification lanes, then promotes it
#                to In Test with a deterministic report; with the switch off
#                that sweep only drains the column. Also runs a cleanup sweep
#                that releases slots + removes worktrees for cards that have
#                left the active states (In Progress/In Review/Testing). A card
#                waiting on the operator in In Test holds no slot (ADR-0070).
#
#   --release    Approved → Released. For each card a human dragged to
#                Approved: enforce the migration gate, squash-merge the
#                green PR via the GitHub API, advance the card to Released
#                (Vercel auto-deploys main → prod for web), and release the
#                slot + worktree. Phase A: no-op. Beta-channel dispatch
#                (iOS/Android/macOS) is a Phase D concern, not built here.
#                FACTORY_TRAIN=1: Approved → On Beta instead, no betas; the
#                release train (scripts/release-train.sh) ships the card.
#
#   --browser    The web runs in Chrome (ADR-0051), last in the loop: at most
#                one of the candidates --watch listed per tick, the Testing
#                column's verify lane first (ADR-0053), then the In Test run.
#
# Each mode acquires its own PID-file lock so multiple modes can run
# back-to-back in one launchd tick without contending. --implement and
# --watch additionally track per-issue worktree slots (slot0|slot1) in
# logs/factory-state.json. factory-agent-loop.sh runs the modes one after
# another under one mutex, but their locks are different, so a mode run by
# hand can overlap the loop's. There is no per-slot file lock: slot_acquire
# reads factory:slot-acquire's answer and defers a card whose slot is in use
# (#466).
#
# Phase gate: --phase A|B|C|D. Refusing to operate outside the requested
# phase is the prompt's job (the bundle includes config.phase); bash
# enforces the structural gate (e.g. "Phase A skips --release entirely").
#
# Kill switches honoured on every cycle:
#   - `logs/factory-state.json::paused === true` (set via
#     `state-cli.mjs factory:pause`) — exit 0 silently.
#   - `factory-pause` label on a board item — bash filters it out before
#     handing the queue to mode-specific work. `driver:interactive` (an
#     interactive session owns the card, ADR-0091) and `release-train` (a
#     Release issue, which scripts/release-train.sh drives) are filtered the
#     same way; see card_opted_out.
#
# Failure trap (exit code != 0): file a `factory-failure`-labelled GitHub
# issue (mirrors the `nightly-failure` pattern in support-agent.sh /
# nightly-support.sh).
#
# Claude effort: --implement runs at ultracode (FACTORY_EFFORT — xhigh reasoning
# + dynamic multi-agent workflows), and a revision run at xhigh
# (FACTORY_REVISION_EFFORT, ADR-0101); --watch fix passes run at xhigh
# (FACTORY_WATCH_EFFORT, ADR-0076); the read-only stages (--plan/replan, the
# code review, the scenario writer, the browser runner, the verification shell
# lane) run at xhigh (FACTORY_PLAN_EFFORT). See the effort block below. Every
# call passes --model: FACTORY_MODEL (opus[1m]), or for the browser runner and
# the scenario writer FACTORY_BROWSER_MODEL / FACTORY_INTEST_MODEL when set
# (ADR-0080, ADR-0101); see the model block after it.

set -euo pipefail

# ── PATH / locale (launchd provides minimal env) ────────────────────────────
# The factory plist sets its own PATH (for the rbenv shims), replacing launchd's
# default and leaving out sbin, where macOS keeps some tools (lsof is only in
# /usr/sbin). Appended, so it can only add commands, never shadow one already on
# PATH. kill_lane_holding_log resolves lsof itself as well, so it does not
# depend on this.
export PATH="$HOME/.local/bin:$PATH:/usr/sbin:/sbin"
# claude from its stable path, ahead of ~/.local/bin (ADR-0115).
# Fail-open: a checkout without the helper runs as before.
if [[ -f "$(dirname "${BASH_SOURCE[0]}")/lib/claude-stable.sh" ]]; then
  # shellcheck source=lib/claude-stable.sh
  source "$(dirname "${BASH_SOURCE[0]}")/lib/claude-stable.sh"
  prefer_stable_claude
fi
export LANG=en_US.UTF-8
export LC_ALL=en_US.UTF-8
# Unattended session marker; interactive-only tools like `pnpm test:live:supabase` refuse under it.
export DRAFTO_UNATTENDED=1

# ── Claude call timeout ─────────────────────────────────────────────────────
# scripts/lib/run-claude.mjs reads CLAUDE_CALL_TIMEOUT_SEC from the env at spawn
# time; defining it here keeps the bash log lines and the wrapper's enforced cap
# in sync. --plan / replan run Claude read-only but at xhigh effort (see the
# effort block below), which thinks longer than the old 180s cap allowed — so
# raise the plan cap and make it a knob (FACTORY_PLAN_TIMEOUT_SEC). A legacy
# CLAUDE_CALL_TIMEOUT_SEC override still wins for back-compat.
export CLAUDE_CALL_TIMEOUT_SEC="${FACTORY_PLAN_TIMEOUT_SEC:-${CLAUDE_CALL_TIMEOUT_SEC:-360}}"
if ! [[ "$CLAUDE_CALL_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid plan timeout ('$CLAUDE_CALL_TIMEOUT_SEC'); defaulting to 360" >&2
  export CLAUDE_CALL_TIMEOUT_SEC=360
fi

# --implement and --watch run Claude through edits + the verification matrix
# (lint/typecheck/test) — --implement at ultracode effort (multi-agent workflows,
# materially longer than a plain run), --watch at xhigh — so they carry generous
# caps and override the plan cap per-call via an inline env prefix on the node
# invocation (below).
IMPLEMENT_TIMEOUT_SEC="${FACTORY_IMPLEMENT_TIMEOUT_SEC:-2700}"
WATCH_TIMEOUT_SEC="${FACTORY_WATCH_TIMEOUT_SEC:-1800}"
# Validate like the plan cap: a non-numeric override would flow to
# run-claude.mjs, which then silently falls back to its own 180s default — a
# premature kill mid-implement, not an obvious error. Guard both symmetrically.
if ! [[ "$IMPLEMENT_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_IMPLEMENT_TIMEOUT_SEC='$IMPLEMENT_TIMEOUT_SEC'; defaulting to 2700" >&2
  IMPLEMENT_TIMEOUT_SEC=2700
fi
if ! [[ "$WATCH_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_WATCH_TIMEOUT_SEC='$WATCH_TIMEOUT_SEC'; defaulting to 1800" >&2
  WATCH_TIMEOUT_SEC=1800
fi

# Implement deadline + resume (ADR-0084). Every --implement run gets a claude
# --session-id and a "Run-time facts" block with its deadlines. A fresh run that
# hits the wall cap, or stops itself with action=incomplete, is recorded as
# resumable, and the next attempt resumes that session (--resume) when
# scripts/lib/implement-resume.mjs says it is safe; at most once per timeout
# chain. FACTORY_IMPLEMENT_RESUME=0 turns resuming off (the deadline facts
# stay). The soft deadline is the cap minus FACTORY_IMPLEMENT_SOFT_MARGIN_MIN;
# the margin is clamped to the cap minus 5 minutes, so a short cap still leaves
# 5 minutes of work before the soft deadline. A record older than FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN is not resumed. At the
# cap, claude gets FACTORY_IMPLEMENT_TERM_GRACE_SEC between SIGTERM and SIGKILL
# to write the interrupted tool call to its transcript.
FACTORY_IMPLEMENT_RESUME="${FACTORY_IMPLEMENT_RESUME:-1}"
case "$FACTORY_IMPLEMENT_RESUME" in
  0|1) : ;;
  *) echo "WARNING: invalid FACTORY_IMPLEMENT_RESUME='$FACTORY_IMPLEMENT_RESUME'; defaulting to 1" >&2
     FACTORY_IMPLEMENT_RESUME=1 ;;
esac
FACTORY_IMPLEMENT_SOFT_MARGIN_MIN="${FACTORY_IMPLEMENT_SOFT_MARGIN_MIN:-15}"
if ! [[ "$FACTORY_IMPLEMENT_SOFT_MARGIN_MIN" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_IMPLEMENT_SOFT_MARGIN_MIN='$FACTORY_IMPLEMENT_SOFT_MARGIN_MIN'; defaulting to 15" >&2
  FACTORY_IMPLEMENT_SOFT_MARGIN_MIN=15
fi
FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN="${FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN:-360}"
if ! [[ "$FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN='$FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN'; defaulting to 360" >&2
  FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN=360
fi
FACTORY_IMPLEMENT_TERM_GRACE_SEC="${FACTORY_IMPLEMENT_TERM_GRACE_SEC:-30}"
if ! [[ "$FACTORY_IMPLEMENT_TERM_GRACE_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_IMPLEMENT_TERM_GRACE_SEC='$FACTORY_IMPLEMENT_TERM_GRACE_SEC'; defaulting to 30" >&2
  FACTORY_IMPLEMENT_TERM_GRACE_SEC=30
fi

# Detached --implement runs (ADR-0085). FACTORY_IMPLEMENT_DETACHED=1 starts each
# --implement claude call detached (scripts/lib/implement-lane.mjs) and lets the
# tick go on to the other modes; a later tick collects the finished run and
# hands it to the same implement_handle_result. 0, the default, runs it in the
# foreground as before. Collection runs whatever the knob says, so a run started
# before a flip back to 0 is still collected. FACTORY_IMPLEMENT_MAX_RUNNING (1 or
# 2) caps the detached runs at once. FACTORY_IMPLEMENT_KILL_GRACE_SEC is how long
# past its cap a run may take to end before its supervisor kills it.
FACTORY_IMPLEMENT_DETACHED="${FACTORY_IMPLEMENT_DETACHED:-0}"
case "$FACTORY_IMPLEMENT_DETACHED" in
  0|1) : ;;
  *) echo "WARNING: invalid FACTORY_IMPLEMENT_DETACHED='$FACTORY_IMPLEMENT_DETACHED'; defaulting to 0" >&2
     FACTORY_IMPLEMENT_DETACHED=0 ;;
esac
FACTORY_IMPLEMENT_MAX_RUNNING="${FACTORY_IMPLEMENT_MAX_RUNNING:-1}"
case "$FACTORY_IMPLEMENT_MAX_RUNNING" in
  1|2) : ;;
  *) echo "WARNING: invalid FACTORY_IMPLEMENT_MAX_RUNNING='$FACTORY_IMPLEMENT_MAX_RUNNING'; defaulting to 1" >&2
     FACTORY_IMPLEMENT_MAX_RUNNING=1 ;;
esac
FACTORY_IMPLEMENT_KILL_GRACE_SEC="${FACTORY_IMPLEMENT_KILL_GRACE_SEC:-300}"
if ! [[ "$FACTORY_IMPLEMENT_KILL_GRACE_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_IMPLEMENT_KILL_GRACE_SEC='$FACTORY_IMPLEMENT_KILL_GRACE_SEC'; defaulting to 300" >&2
  FACTORY_IMPLEMENT_KILL_GRACE_SEC=300
fi
# Set only while a detached run is being collected: the run's end, which the
# session-limit check and the never-started check read in place of "now".
SESSION_LIMIT_NOW=""
IMPL_END_EPOCH=""
IMPL_END_ISO=""
# The cards a detached run holds (" 12 34 "), and whether that could be read.
IMPLEMENT_LIVE_ISSUES=" "
IMPLEMENT_LIVE_KNOWN=1
IMPLEMENT_COLLECTED_ISSUES=" "

# ── Claude background-task wait ─────────────────────────────────────────────
# In `-p` (print) mode, claude waits only 600s for background tasks (workflow
# agents, background subagents) after its final turn, then kills them and
# exits 0. At ultracode effort the implementer hands most of the work to such
# workflows, so every long run ended with "Background tasks still running after
# 600s; terminating", no summary line, nothing committed and one attempt burned.
# #623 lost all four implement attempts this way on 2026-09-14. Wait without a
# ceiling instead: every call site is already bounded by its run-with-timeout
# wall cap (the *_TIMEOUT_SEC knobs above), so a stuck workflow still ends in a
# timeout rather than a hang.
export CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS="${FACTORY_BG_WAIT_CEILING_MS:-0}"
if ! [[ "$CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS" =~ ^[0-9]+$ ]]; then
  echo "WARNING: invalid FACTORY_BG_WAIT_CEILING_MS='$CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS'; defaulting to 0" >&2
  export CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0
fi

# Retry budget shared by --plan / --implement / --watch. After this many failed
# Claude invocations on one issue, the card is parked in Blocked for a human.
# Raised from 5 to 10 (ADR-0076): review-thread fix passes spend from the same
# budget, and #797 was parked over a one-line docs nit after two of its five
# attempts went to factory-side failures.
FACTORY_MAX_ATTEMPTS="${FACTORY_MAX_ATTEMPTS:-10}"
# No leading zeros: bash arithmetic reads "08" as invalid octal, and a failed
# -ge comparison would mean an unlimited budget.
if ! [[ "$FACTORY_MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_MAX_ATTEMPTS='$FACTORY_MAX_ATTEMPTS'; defaulting to 10" >&2
  FACTORY_MAX_ATTEMPTS=10
fi

# Automatic re-runs per PR head SHA for required checks GitHub cancelled before
# they could judge the code (no runner acquired). Spent → one comment and a hold.
# See rerun_infra_failures. Red checks a no-op fix pass left as they were spend
# the same budget, and park the card in Blocked once it is spent (ADR-0102).
FACTORY_CI_RERUN_MAX="${FACTORY_CI_RERUN_MAX:-2}"
# No leading zeros: bash arithmetic reads "08" as invalid octal, and a failed
# -ge comparison would mean an unlimited budget.
if ! [[ "$FACTORY_CI_RERUN_MAX" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_CI_RERUN_MAX='$FACTORY_CI_RERUN_MAX'; defaulting to 2" >&2
  FACTORY_CI_RERUN_MAX=2
fi

# Times --watch may update an In Review PR that is behind main before promoting
# it to In Test (ADR-0070), per In Review stint. Each update re-runs CI and the
# code review, so a busy main can't hold a card in In Review forever: once spent,
# the card is promoted behind main and --release updates it at merge time.
FACTORY_MAX_BRANCH_UPDATES="${FACTORY_MAX_BRANCH_UPDATES:-3}"
if ! [[ "$FACTORY_MAX_BRANCH_UPDATES" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_MAX_BRANCH_UPDATES='$FACTORY_MAX_BRANCH_UPDATES'; defaulting to 3" >&2
  FACTORY_MAX_BRANCH_UPDATES=3
fi

# Times the migration renumber gate (ADR-0077) may rename one card's migrations
# after main moved past them. Stored per issue as migrationRenumbers and never
# reset by the factory: past the cap the gate renames nothing and posts a
# comment, and the card goes on to the fix loop's recipe as before. The
# implement post-check's renames (ADR-0079) neither read nor spend it.
FACTORY_MAX_MIGRATION_RENUMBERS="${FACTORY_MAX_MIGRATION_RENUMBERS:-3}"
if ! [[ "$FACTORY_MAX_MIGRATION_RENUMBERS" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_MAX_MIGRATION_RENUMBERS='$FACTORY_MAX_MIGRATION_RENUMBERS'; defaulting to 3" >&2
  FACTORY_MAX_MIGRATION_RENUMBERS=3
fi

# Ticks --release may hold an Approved card on one head because the migration
# renumber gate errored (a failed lookup, precheck or push). Stored per issue as
# renumberErrors ("<head sha>:<count>"); a new head starts at zero. Once the
# count reaches this, the card goes on to the CI gate as before ADR-0077, so a
# gate that fails every tick can't park it in Approved for good.
FACTORY_MAX_MIGRATION_RENUMBER_ERRORS="${FACTORY_MAX_MIGRATION_RENUMBER_ERRORS:-3}"
if ! [[ "$FACTORY_MAX_MIGRATION_RENUMBER_ERRORS" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_MAX_MIGRATION_RENUMBER_ERRORS='$FACTORY_MAX_MIGRATION_RENUMBER_ERRORS'; defaulting to 3" >&2
  FACTORY_MAX_MIGRATION_RENUMBER_ERRORS=3
fi

# Fallback backoff (minutes) when a claude call dies on a session/usage limit
# but the reset time can't be parsed from the transcript. The factory pauses
# itself for this long, then re-checks. When the reset time IS parseable we
# pause until then instead. See check_session_limit / pause_for_session_limit.
FACTORY_LIMIT_FALLBACK_MIN="${FACTORY_LIMIT_FALLBACK_MIN:-30}"
if ! [[ "$FACTORY_LIMIT_FALLBACK_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_LIMIT_FALLBACK_MIN='$FACTORY_LIMIT_FALLBACK_MIN'; defaulting to 30" >&2
  FACTORY_LIMIT_FALLBACK_MIN=30
fi

# ── Claude effort levels ────────────────────────────────────────────────────
# --implement runs at "ultracode": xhigh reasoning + dynamic multi-agent
# workflow orchestration. --watch fix passes (CI fixes, review threads, conflict
# passes) run at plain "xhigh" (ADR-0076): they are small, and at ultracode the
# agent would finish the fix, then start a review workflow and wait on it until
# the wall cap killed it with nothing committed (#797, 2026-11-10). Read-only
# planning (--plan / replan) runs at plain "xhigh": deeper reasoning, no
# workflow fan-out (cheaper on the shared subscription). All three are env
# knobs; run-claude.mjs forwards --effort verbatim to `claude`. If the Workflows
# feature is disabled on the account, ultracode degrades safely to xhigh (no
# error). Plain strings,
# never arrays — expanding an empty array under `set -u` throws "unbound
# variable" on the Mac mini's bash 3.2 (see the parity_violation note below).
# The `case` allowlist doubles as the no-word-split / no-empty guard so
# `--effort "$VAR"` is always a single safe token.
FACTORY_EFFORT="${FACTORY_EFFORT:-ultracode}"          # --implement
case "$FACTORY_EFFORT" in
  ultracode|max|xhigh|high|medium|low) : ;;
  *) echo "WARNING: invalid FACTORY_EFFORT='$FACTORY_EFFORT'; defaulting to ultracode" >&2
     FACTORY_EFFORT="ultracode" ;;
esac
FACTORY_WATCH_EFFORT="${FACTORY_WATCH_EFFORT:-xhigh}"  # --watch fix passes
case "$FACTORY_WATCH_EFFORT" in
  ultracode|max|xhigh|high|medium|low) : ;;
  *) echo "WARNING: invalid FACTORY_WATCH_EFFORT='$FACTORY_WATCH_EFFORT'; defaulting to xhigh" >&2
     FACTORY_WATCH_EFFORT="xhigh" ;;
esac
FACTORY_PLAN_EFFORT="${FACTORY_PLAN_EFFORT:-xhigh}"    # every read-only stage
case "$FACTORY_PLAN_EFFORT" in
  ultracode|max|xhigh|high|medium|low) : ;;
  *) echo "WARNING: invalid FACTORY_PLAN_EFFORT='$FACTORY_PLAN_EFFORT'; defaulting to xhigh" >&2
     FACTORY_PLAN_EFFORT="xhigh" ;;
esac
# A revision run (a card that already has a factory PR, open or closed, plus
# new owner feedback) is a small change to code that already exists, so it runs
# at plain xhigh, not ultracode (ADR-0101): at ultracode it fanned out workflows
# for a one-line change. implement_effort picks between the two for each
# --implement run, and the run-time facts' `effort` tells the agent which one.
# Setting this to ultracode alone restores Workflows on revisions.
FACTORY_REVISION_EFFORT="${FACTORY_REVISION_EFFORT:-xhigh}"  # --implement revision runs
case "$FACTORY_REVISION_EFFORT" in
  ultracode|max|xhigh|high|medium|low) : ;;
  *) echo "WARNING: invalid FACTORY_REVISION_EFFORT='$FACTORY_REVISION_EFFORT'; defaulting to xhigh" >&2
     FACTORY_REVISION_EFFORT="xhigh" ;;
esac

# ── Claude model knobs (ADR-0080, ADR-0101) ─────────────────────────────────
# Every factory Claude call passes --model, so the factory never runs on
# whatever model ~/.claude/settings.json or the CLI happens to default to
# (ADR-0101). FACTORY_MODEL is that model, opus[1m] by default. Two read-only
# stages can run on another one: FACTORY_BROWSER_MODEL for the browser runner
# (all of its kinds: intest, verify and plan) and FACTORY_INTEST_MODEL for the
# scenario writer (In Test and Testing). Empty, their default, means
# FACTORY_MODEL. A value must be a model alias (opus, sonnet, haiku, fable) or
# a full claude-… name, optionally with the [1m] suffix; an invalid
# FACTORY_MODEL warns and falls back to opus[1m], an invalid stage knob warns
# and falls back to empty (FACTORY_MODEL). The pattern also keeps the value one
# safe argv token (no spaces, no leading dash). Always quote an expansion:
# unquoted, opus[1m] is a glob. Functions read "${FACTORY_MODEL:-opus[1m]}",
# so a test that loads one without this block still runs under `set -u`.
# scripts/lib/claude-model.mjs holds the same pattern for the node lanes.
MODEL_KNOB_RE='^(claude-[a-z0-9-]+|opus|sonnet|haiku|fable)(\[1m\])?$'
FACTORY_MODEL="${FACTORY_MODEL:-opus[1m]}"          # every call, unless a stage knob below says otherwise
if [[ ! "$FACTORY_MODEL" =~ $MODEL_KNOB_RE ]]; then
  echo "WARNING: invalid FACTORY_MODEL='$FACTORY_MODEL'; defaulting to opus[1m]" >&2
  FACTORY_MODEL="opus[1m]"
fi
FACTORY_BROWSER_MODEL="${FACTORY_BROWSER_MODEL:-}"  # browser runner, every kind
if [[ -n "$FACTORY_BROWSER_MODEL" && ! "$FACTORY_BROWSER_MODEL" =~ $MODEL_KNOB_RE ]]; then
  echo "WARNING: invalid FACTORY_BROWSER_MODEL='$FACTORY_BROWSER_MODEL'; using FACTORY_MODEL" >&2
  FACTORY_BROWSER_MODEL=""
fi
FACTORY_INTEST_MODEL="${FACTORY_INTEST_MODEL:-}"    # scenario writer (In Test, Testing)
if [[ -n "$FACTORY_INTEST_MODEL" && ! "$FACTORY_INTEST_MODEL" =~ $MODEL_KNOB_RE ]]; then
  echo "WARNING: invalid FACTORY_INTEST_MODEL='$FACTORY_INTEST_MODEL'; using FACTORY_MODEL" >&2
  FACTORY_INTEST_MODEL=""
fi

# pnpm install in a fresh worktree. node_modules is seeded from the main
# checkout by clonefile first (seed_worktree_node_modules), so this is a near-
# instant offline reconcile; the cap only fires on a pathological hang (e.g. the
# store volume vanished). Bounding it stops a stuck install from holding the
# implement lock for hours and starving every other card (#451).
INSTALL_TIMEOUT_SEC="${FACTORY_INSTALL_TIMEOUT_SEC:-600}"
# Validate before use: a non-numeric override would make every run-with-timeout
# call exit on the usage path, churning attempts. (log() isn't defined this
# early in the script, so warn on stderr — it lands in the launchd log.)
if ! [[ "$INSTALL_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_INSTALL_TIMEOUT_SEC='$INSTALL_TIMEOUT_SEC'; defaulting to 600" >&2
  INSTALL_TIMEOUT_SEC=600
fi

# Wall-clock cap per gh call, enforced by the gh() wrapper below. On #748 one
# `gh issue comment` sat idle for 2+ days and, with nothing bounding it, held
# the loop lock and froze every card until it was killed by hand. Exported so
# the node helpers this script starts apply the same cap (lib/gh-timeout.mjs).
# At most five digits: from 2147484 s up, node's timer overflows and fires
# after 1 ms, which would kill every gh call at once.
FACTORY_GH_TIMEOUT_SEC="${FACTORY_GH_TIMEOUT_SEC:-120}"
if ! [[ "$FACTORY_GH_TIMEOUT_SEC" =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo "WARNING: invalid FACTORY_GH_TIMEOUT_SEC='$FACTORY_GH_TIMEOUT_SEC'; defaulting to 120" >&2
  FACTORY_GH_TIMEOUT_SEC=120
fi
export FACTORY_GH_TIMEOUT_SEC

# Minimum free disk (whole GiB) on the worktree volume before the factory will
# start implementing a card. Below this, the card is parked in Blocked with a
# comment rather than failing mid-build on a full disk (#451). The clonefile
# seed adds ~0 bytes, so this mainly protects the build/test phase.
FACTORY_MIN_FREE_DISK_GB="${FACTORY_MIN_FREE_DISK_GB:-3}"
# Validate: a non-numeric override silently disables the guard (arithmetic
# context treats garbage as 0, so nothing is ever below threshold).
if ! [[ "$FACTORY_MIN_FREE_DISK_GB" =~ ^[0-9]+$ ]]; then
  echo "WARNING: invalid FACTORY_MIN_FREE_DISK_GB='$FACTORY_MIN_FREE_DISK_GB'; defaulting to 3" >&2
  FACTORY_MIN_FREE_DISK_GB=3
fi

# Wall-clock cap for the In Test scenario writer. It is a read-only stage (read
# the diff, post one comment), so it needs far less than the code-writing modes.
FACTORY_INTEST_TIMEOUT_SEC="${FACTORY_INTEST_TIMEOUT_SEC:-600}"
if ! [[ "$FACTORY_INTEST_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_INTEST_TIMEOUT_SEC='$FACTORY_INTEST_TIMEOUT_SEC'; defaulting to 600" >&2
  FACTORY_INTEST_TIMEOUT_SEC=600
fi
INTEST_TIMEOUT_SEC="$FACTORY_INTEST_TIMEOUT_SEC"

# Incremental scenario rewrite (ADR-0082). When a card's head moves, the
# scenario writer gets its own latest scenario plus only the files whose patch
# changed since, instead of the whole PR diff. 0 always sends the whole diff,
# as before. It falls back to the whole diff by itself when the delta is over
# FACTORY_SCENARIO_DELTA_MAX_LINES lines, and after FACTORY_SCENARIO_FULL_EVERY
# incremental rounds in a row, so a scenario can't drift for ever on patches.
FACTORY_SCENARIO_INCREMENTAL="${FACTORY_SCENARIO_INCREMENTAL:-1}"
if [[ "$FACTORY_SCENARIO_INCREMENTAL" != "0" && "$FACTORY_SCENARIO_INCREMENTAL" != "1" ]]; then
  echo "WARNING: invalid FACTORY_SCENARIO_INCREMENTAL='$FACTORY_SCENARIO_INCREMENTAL'; defaulting to 1" >&2
  FACTORY_SCENARIO_INCREMENTAL=1
fi
FACTORY_SCENARIO_DELTA_MAX_LINES="${FACTORY_SCENARIO_DELTA_MAX_LINES:-800}"
if ! [[ "$FACTORY_SCENARIO_DELTA_MAX_LINES" =~ ^[1-9][0-9]{0,6}$ ]]; then
  echo "WARNING: invalid FACTORY_SCENARIO_DELTA_MAX_LINES='$FACTORY_SCENARIO_DELTA_MAX_LINES'; defaulting to 800" >&2
  FACTORY_SCENARIO_DELTA_MAX_LINES=800
fi
FACTORY_SCENARIO_FULL_EVERY="${FACTORY_SCENARIO_FULL_EVERY:-4}"
if ! [[ "$FACTORY_SCENARIO_FULL_EVERY" =~ ^[1-9][0-9]{0,3}$ ]]; then
  echo "WARNING: invalid FACTORY_SCENARIO_FULL_EVERY='$FACTORY_SCENARIO_FULL_EVERY'; defaulting to 4" >&2
  FACTORY_SCENARIO_FULL_EVERY=4
fi

# Wall-clock cap for the code-review stage. Also read-only, but it reads the
# whole diff and reasons about cross-platform invariants, so it gets more room
# than the scenario writer and less than the code-writing modes.
FACTORY_REVIEW_TIMEOUT_SEC="${FACTORY_REVIEW_TIMEOUT_SEC:-900}"
if ! [[ "$FACTORY_REVIEW_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_REVIEW_TIMEOUT_SEC='$FACTORY_REVIEW_TIMEOUT_SEC'; defaulting to 900" >&2
  FACTORY_REVIEW_TIMEOUT_SEC=900
fi
REVIEW_TIMEOUT_SEC="$FACTORY_REVIEW_TIMEOUT_SEC"

# ── CodeRabbit CLI gap-fill lane (ADR-0036) ────────────────────────────────
# The CodeRabbit PR bot is on the free OSS tier and often doesn't review a head
# SHA at all (rate-limited, auto-paused after 2 commits, <10-star skip). When it
# didn't, --watch runs the CodeRabbit CLI (its own free 3/hour allowance) on the
# converged PR in a detached background worktree and posts the findings as review
# threads, which the ADR-0035 fix loop answers like any other. The card holds in
# In Review while that is pending, bounded by FACTORY_CR_HOLD_MAX_MIN plus the
# run timeout, and is promoted with a "not reviewed" note if coverage never
# comes. Off by default; decisions live in scripts/lib/coderabbit-cli.mjs, which
# reads these knobs from the environment (FACTORY_CR_CLI_BIN is passed through
# as-is). See docs/adr/0036-factory-coderabbit-cli-gap-fill.md.
FACTORY_CR_CLI="${FACTORY_CR_CLI:-0}"
if [[ "$FACTORY_CR_CLI" != "0" && "$FACTORY_CR_CLI" != "1" ]]; then
  echo "WARNING: invalid FACTORY_CR_CLI='$FACTORY_CR_CLI'; defaulting to 0" >&2
  FACTORY_CR_CLI=0
fi
FACTORY_CR_CLI_MAX_PER_HOUR="${FACTORY_CR_CLI_MAX_PER_HOUR:-3}"
FACTORY_CR_CLI_MAX_RUNS_PER_CARD="${FACTORY_CR_CLI_MAX_RUNS_PER_CARD:-2}"
FACTORY_CR_CLI_TIMEOUT_MIN="${FACTORY_CR_CLI_TIMEOUT_MIN:-45}"
FACTORY_CR_BOT_GRACE_MIN="${FACTORY_CR_BOT_GRACE_MIN:-15}"
FACTORY_CR_HOLD_MAX_MIN="${FACTORY_CR_HOLD_MAX_MIN:-60}"
# Validate before exporting, like the timeouts above: a garbage value would reach
# coderabbit-cli.mjs as NaN, every comparison against NaN is false, and the
# budget / hold caps would silently never fire.
for _cr_knob in FACTORY_CR_CLI_MAX_PER_HOUR:3 FACTORY_CR_CLI_MAX_RUNS_PER_CARD:2 \
    FACTORY_CR_CLI_TIMEOUT_MIN:45 FACTORY_CR_BOT_GRACE_MIN:15 FACTORY_CR_HOLD_MAX_MIN:60; do
  _cr_name="${_cr_knob%%:*}"
  _cr_default="${_cr_knob##*:}"
  if ! [[ "${!_cr_name}" =~ ^[1-9][0-9]*$ ]]; then
    echo "WARNING: invalid $_cr_name='${!_cr_name}'; defaulting to $_cr_default" >&2
    printf -v "$_cr_name" '%s' "$_cr_default"
  fi
done
unset _cr_knob _cr_name _cr_default
export FACTORY_CR_CLI FACTORY_CR_CLI_MAX_PER_HOUR FACTORY_CR_CLI_MAX_RUNS_PER_CARD \
  FACTORY_CR_CLI_TIMEOUT_MIN FACTORY_CR_BOT_GRACE_MIN FACTORY_CR_HOLD_MAX_MIN

# ── Pre-merge beta dispatch (In Test) ──────────────────────────────────────
# Off by default. Deliberately separate from the Phase-D post-merge lane: a card
# in In Test needs a testable native build BEFORE the merge gate, but enabling
# that must not also switch on post-merge auto-dispatch (a much bigger blast
# radius). Desktop carries its own knob because CI never builds macOS: only a
# TestFlight build that opens a note proves a desktop build root works, so the
# operator turns it on once one has. A green compile proves nothing there.
# See ADR-0030, ADR-0067 and docs/operations/factory-runbook.md.
FACTORY_INTEST_BETA="${FACTORY_INTEST_BETA:-0}"
FACTORY_INTEST_BETA_DESKTOP="${FACTORY_INTEST_BETA_DESKTOP:-0}"
# Reuse a lane's last successful pre-merge beta for a new PR head when nothing
# the lane builds from changed since (ADR-0081). On by default; 0 rebuilds every
# lane for every head, as before. It's a kill switch, so a value it doesn't know
# turns it off.
FACTORY_INTEST_BETA_REUSE="${FACTORY_INTEST_BETA_REUSE:-1}"
if [[ "$FACTORY_INTEST_BETA_REUSE" != "0" && "$FACTORY_INTEST_BETA_REUSE" != "1" ]]; then
  echo "WARNING: invalid FACTORY_INTEST_BETA_REUSE='$FACTORY_INTEST_BETA_REUSE'; turning beta reuse off" >&2
  FACTORY_INTEST_BETA_REUSE=0
fi
# Never reuse a build older than this many days. TestFlight expires a build
# after 90, so this leaves a tester a month to finish with one.
FACTORY_INTEST_BETA_REUSE_MAX_DAYS="${FACTORY_INTEST_BETA_REUSE_MAX_DAYS:-60}"
if ! [[ "$FACTORY_INTEST_BETA_REUSE_MAX_DAYS" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_INTEST_BETA_REUSE_MAX_DAYS='$FACTORY_INTEST_BETA_REUSE_MAX_DAYS'; defaulting to 60" >&2
  FACTORY_INTEST_BETA_REUSE_MAX_DAYS=60
fi

# ── Production release train ───────────────────────────────────────────────
# Off by default. With FACTORY_TRAIN=1 a card --release merges goes to On Beta
# instead of Released and gets no Phase D betas (with no On Beta column on the
# board, --release merges nothing): scripts/release-train.sh, run by the loop after --release, collects
# the merged cards on one Release issue, builds the candidates from main and
# ships them once the operator drags that issue to Approved. Anything but "1"
# is off, and off is exactly the behaviour before the train existed.
FACTORY_TRAIN="${FACTORY_TRAIN:-0}"

# ── Browser runner (Claude in Chrome, ADR-0051) ────────────────────────────
# On by default; FACTORY_BROWSER=0 in the plist turns it off. ONE kind of claude
# call gets Chrome: run_browser_task, a locked-down session (dontAsk, no built-in
# tools, a guard hook pinning the Mac mini's browser and the run's exact target
# host). Every other call passes --no-chrome, because the code-writing stages
# have Bash and file access and the browser is the operator's own signed-in
# profile. FACTORY_BROWSER_KINDS picks which uses are live: `intest` (the In
# Test web run, which posts its own report), `verify` (the Testing column's
# browser lane, ADR-0053: its report goes into the verification report) and
# `plan` (the plan-stage browser probe, ADR-0071: its report goes into the
# probe's report comment). All three are on by default; `verify` is inert while
# FACTORY_VERIFY=0, since only the Testing sweep queues it, and `plan` while
# FACTORY_PLAN_PROBE=0, since only the planner queues it. Only an unset switch
# gets the default (`-`, not `:-`): an empty one is invalid and turns the
# runner off, like any other value.
FACTORY_BROWSER="${FACTORY_BROWSER-1}"
if [[ "$FACTORY_BROWSER" != "0" && "$FACTORY_BROWSER" != "1" ]]; then
  echo "WARNING: invalid FACTORY_BROWSER='$FACTORY_BROWSER'; turning the browser runner off" >&2
  FACTORY_BROWSER=0
fi
# Comma list. Unknown words are dropped (with a warning) rather than failing the
# tick, and the result is re-joined with commas so the membership test in
# browser_kind_enabled can match ",word," exactly.
FACTORY_BROWSER_KINDS="${FACTORY_BROWSER_KINDS:-intest,verify,plan}"
_bk_out=""
_bk_rest="$FACTORY_BROWSER_KINDS,"
while [[ -n "$_bk_rest" ]]; do
  _bk_word="${_bk_rest%%,*}"
  _bk_rest="${_bk_rest#*,}"
  _bk_word="${_bk_word// /}"
  [[ -n "$_bk_word" ]] || continue
  case "$_bk_word" in
    intest|verify|plan) [[ ",$_bk_out," == *",$_bk_word,"* ]] || _bk_out="${_bk_out:+$_bk_out,}$_bk_word" ;;
    *) echo "WARNING: unknown FACTORY_BROWSER_KINDS entry '$_bk_word'; ignoring it" >&2 ;;
  esac
done
FACTORY_BROWSER_KINDS="$_bk_out"
unset _bk_out _bk_rest _bk_word
# The only browser the runner may select (this Mac mini's Chrome, never the
# MacBook's). The guard hook enforces it; this is just where the id comes from.
FACTORY_BROWSER_DEVICE_ID="${FACTORY_BROWSER_DEVICE_ID:-9796912b-8977-4d74-9c08-d9bb283b9496}"
if ! [[ "$FACTORY_BROWSER_DEVICE_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  echo "WARNING: invalid FACTORY_BROWSER_DEVICE_ID='$FACTORY_BROWSER_DEVICE_ID'; turning the browser runner off" >&2
  FACTORY_BROWSER=0
fi
FACTORY_BROWSER_TIMEOUT_SEC="${FACTORY_BROWSER_TIMEOUT_SEC:-900}"
if ! [[ "$FACTORY_BROWSER_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_BROWSER_TIMEOUT_SEC='$FACTORY_BROWSER_TIMEOUT_SEC'; defaulting to 900" >&2
  FACTORY_BROWSER_TIMEOUT_SEC=900
fi
# The weekly hosting-usage readout (ADR-0093, `--usage-readout`, its own launchd
# job on Sunday evening): a read-only run of this runner on the Vercel and
# Supabase usage dashboards. FACTORY_USAGE_READOUT=0 (or FACTORY_BROWSER=0)
# turns it off. The two pages are the only ones the guard lets it open; the
# Supabase one names the org, so it is set once on the Mac mini. The figures go
# to Drafto's POST /api/cron/hosted-usage with the route's own secret, read from
# a mode-600 file by usage-readout.mjs, never by bash.
FACTORY_USAGE_READOUT="${FACTORY_USAGE_READOUT:-1}"
FACTORY_USAGE_VERCEL_URL="${FACTORY_USAGE_VERCEL_URL:-https://vercel.com/jakubanderwalds-projects/~/usage}"
FACTORY_USAGE_SUPABASE_URL="${FACTORY_USAGE_SUPABASE_URL:-}"
FACTORY_USAGE_POST_URL="${FACTORY_USAGE_POST_URL:-https://drafto.eu/api/cron/hosted-usage}"
FACTORY_USAGE_SECRET_FILE="${FACTORY_USAGE_SECRET_FILE:-$HOME/drafto-secrets/hosted-usage.env}"
case "$FACTORY_USAGE_SECRET_FILE" in "~/"*) FACTORY_USAGE_SECRET_FILE="$HOME/${FACTORY_USAGE_SECRET_FILE#\~/}" ;; esac
# Seconds the browser runner holds the preview sign-in lease
# (scripts/lib/browser-signin.mjs). Supabase keeps one live magic-link token
# per user, so a newer mint kills an older link that hasn't been opened yet.
# The runner and the verification shell lane sign in as the same test account,
# so each takes the lease ($SIGNIN_LEASE_FILE) before it mints. The runner
# opens its link early in its session, so a few minutes covers it; the lease is
# released when the run ends, and expires on its own if it isn't.
FACTORY_SIGNIN_LEASE_SEC="${FACTORY_SIGNIN_LEASE_SEC:-300}"
if ! [[ "$FACTORY_SIGNIN_LEASE_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_SIGNIN_LEASE_SEC='$FACTORY_SIGNIN_LEASE_SEC'; defaulting to 300" >&2
  FACTORY_SIGNIN_LEASE_SEC=300
fi
# Credentials of the dedicated dev-Supabase account the runner signs in as.
# Never the CI E2E user and never a prod account. Read by node (the bundle
# builder and the report scanner), never sourced into this shell.
FACTORY_BROWSER_ACCOUNT_FILE="${FACTORY_BROWSER_ACCOUNT_FILE:-$HOME/drafto-secrets/browser-account.env}"
# The dev Supabase service-role key the runner's one-time preview sign-in link
# is minted with (scripts/lib/browser-signin.mjs). Claude in Chrome won't type
# a password on a preview, so the runner opens that link instead. Dev only:
# minting refuses any other project. Never reaches the runner.
FACTORY_BROWSER_SIGNIN_KEY_FILE="${FACTORY_BROWSER_SIGNIN_KEY_FILE:-$HOME/drafto-secrets/dev-supabase-admin.env}"
# A launchd plist doesn't expand `~`, so an operator's `~/drafto-secrets/…`
# would reach node as a literal path and every run would fail its preflight.
case "$FACTORY_BROWSER_ACCOUNT_FILE" in "~/"*) FACTORY_BROWSER_ACCOUNT_FILE="$HOME/${FACTORY_BROWSER_ACCOUNT_FILE#\~/}" ;; esac
# Opt-in runner capabilities (ADR-0073), each off unless exactly 1. They apply
# to the intest and verify kinds, never to the plan-stage probe.
#   FACTORY_BROWSER_UPLOADS — file_upload, only for files generated from the
#     scenario's `### Fixtures` section into the run's fixtures/ directory;
#   FACTORY_BROWSER_JS      — javascript_tool, for read-only page checks;
#   FACTORY_BROWSER_ADMIN   — steps marked `(admin)`, signed in as the admin
#     account in FACTORY_BROWSER_ADMIN_ACCOUNT_FILE (its email only, as
#     FACTORY_BROWSER_ADMIN_EMAIL=; the factory's own admin account on dev,
#     jakub+factory-admin@anderwald.info) by one-time link.
# FACTORY_DEV_INSPECT (the verification block below) also gives the runner
# Bash for exactly `dev-inspect`.
FACTORY_BROWSER_UPLOADS="${FACTORY_BROWSER_UPLOADS:-0}"
FACTORY_BROWSER_JS="${FACTORY_BROWSER_JS:-0}"
FACTORY_BROWSER_ADMIN="${FACTORY_BROWSER_ADMIN:-0}"
for _bk in FACTORY_BROWSER_UPLOADS FACTORY_BROWSER_JS FACTORY_BROWSER_ADMIN; do
  if [[ "${!_bk}" != "0" && "${!_bk}" != "1" ]]; then
    echo "WARNING: invalid $_bk='${!_bk}'; defaulting to 0" >&2
    printf -v "$_bk" '%s' 0
  fi
done
unset _bk
FACTORY_BROWSER_ADMIN_ACCOUNT_FILE="${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE:-$HOME/drafto-secrets/browser-admin-account.env}"
case "$FACTORY_BROWSER_ADMIN_ACCOUNT_FILE" in "~/"*) FACTORY_BROWSER_ADMIN_ACCOUNT_FILE="$HOME/${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE#\~/}" ;; esac
case "$FACTORY_BROWSER_SIGNIN_KEY_FILE" in "~/"*) FACTORY_BROWSER_SIGNIN_KEY_FILE="$HOME/${FACTORY_BROWSER_SIGNIN_KEY_FILE#\~/}" ;; esac
# Most runner attempts per head SHA before the card waits for a new commit.
FACTORY_BROWSER_MAX_ATTEMPTS=2
# The preview-only route the runner's one-time sign-in link opens (ADR-0051). A
# branch cut before it landed doesn't have it: its preview sends the link to
# /login, so a browser run there can only end as signin-failed.
FACTORY_SIGNIN_ROUTE_PATH="apps/web/src/app/auth/test-sign-in/route.ts"

# ── Test-run screenshots on GitHub (scripts/lib/evidence-upload.mjs, ADR-0096) ─
# On by default. The browser runner's posted report (the intest kind) and the
# verification report's Web lane embed the run's screenshots: after the run,
# and only once its report's secret scan has passed, the factory's own node
# code publishes them as a parentless commit on refs/factory-evidence/… in this
# repo, and the comment shows them by URLs pinned to that commit. Each image is
# checked first (only files the guard copied, regular files under a size cap,
# real PNG/JPEG bytes) and OCR-scanned for secrets with $LOG_DIR/bin/ocr, which
# is compiled from the macOS harness's ocr.swift. Nothing is published until
# the operator's one-time `evidence-upload.mjs selftest` has passed on the real
# repo (docs/operations/factory-runbook.md). FACTORY_EVIDENCE_UPLOAD=0 keeps
# every screenshot on the Mac mini, as before; a bad value does the same. A
# failed upload never blocks or moves a card: the report is posted without
# them, saying why.
FACTORY_EVIDENCE_UPLOAD="${FACTORY_EVIDENCE_UPLOAD:-1}"
if [[ "$FACTORY_EVIDENCE_UPLOAD" != "0" && "$FACTORY_EVIDENCE_UPLOAD" != "1" ]]; then
  echo "WARNING: invalid FACTORY_EVIDENCE_UPLOAD='$FACTORY_EVIDENCE_UPLOAD'; keeping screenshots on the Mac mini" >&2
  FACTORY_EVIDENCE_UPLOAD=0
fi
# evidence-upload.mjs reads the switch itself too.
export FACTORY_EVIDENCE_UPLOAD

# ── Plan-stage browser probe (scripts/lib/plan-probe.mjs, ADR-0071) ───────
# Off by default. With FACTORY_PLAN_PROBE=1 (and the browser runner's `plan`
# kind on), the planner may request a probe on a web card: bash pushes a
# throwaway branch, factory/plan-probe-<issue> (never a PR), carrying main plus,
# when the planner wrote one, a minimal spike of its proposed change. Vercel
# builds a dev-Supabase preview of it; the browser runner runs the planner's
# checks there, bash records an allowlist of response headers, posts one probe
# report and deletes the branch, and the planner folds the result into the
# plan. It runs model-written code on a preview before the plan is approved:
# ADR-0071 records that tradeoff. FACTORY_PLAN_PROBE_SPIKE=0 keeps probes on
# but always on main's own code. A bad value warns and falls back.
FACTORY_PLAN_PROBE="${FACTORY_PLAN_PROBE:-0}"
if [[ "$FACTORY_PLAN_PROBE" != "0" && "$FACTORY_PLAN_PROBE" != "1" ]]; then
  echo "WARNING: invalid FACTORY_PLAN_PROBE='$FACTORY_PLAN_PROBE'; turning the plan probe off" >&2
  FACTORY_PLAN_PROBE=0
fi
FACTORY_PLAN_PROBE_SPIKE="${FACTORY_PLAN_PROBE_SPIKE:-1}"
if [[ "$FACTORY_PLAN_PROBE_SPIKE" != "0" && "$FACTORY_PLAN_PROBE_SPIKE" != "1" ]]; then
  echo "WARNING: invalid FACTORY_PLAN_PROBE_SPIKE='$FACTORY_PLAN_PROBE_SPIKE'; probing main only" >&2
  FACTORY_PLAN_PROBE_SPIKE=0
fi
# Probe rounds per issue (factory:plan-probe-reset gives them back).
FACTORY_PLAN_PROBE_MAX_ROUNDS="${FACTORY_PLAN_PROBE_MAX_ROUNDS:-2}"
if ! [[ "$FACTORY_PLAN_PROBE_MAX_ROUNDS" =~ ^[1-9]$ ]]; then
  echo "WARNING: invalid FACTORY_PLAN_PROBE_MAX_ROUNDS='$FACTORY_PLAN_PROBE_MAX_ROUNDS'; defaulting to 2" >&2
  FACTORY_PLAN_PROBE_MAX_ROUNDS=2
fi
# Minutes a probe waits for its preview to appear; a build Vercel has started
# gets three times that before the round ends as failed:no-preview.
FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN="${FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN:-15}"
if ! [[ "$FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN='$FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN'; defaulting to 15" >&2
  FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN=15
fi
# The planner's wall cap when a probe is available (writing checks and a spike
# takes longer than a plan alone). The larger of this and the plan cap wins.
FACTORY_PLAN_PROBE_TIMEOUT_SEC="${FACTORY_PLAN_PROBE_TIMEOUT_SEC:-900}"
if ! [[ "$FACTORY_PLAN_PROBE_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_PLAN_PROBE_TIMEOUT_SEC='$FACTORY_PLAN_PROBE_TIMEOUT_SEC'; defaulting to 900" >&2
  FACTORY_PLAN_PROBE_TIMEOUT_SEC=900
fi
# Browser sessions per probe commit, and replans that may try to fold one
# result in before bash stops asking (so a planner that never writes the ack
# can't replan every tick).
FACTORY_PLAN_PROBE_MAX_ATTEMPTS=2
FACTORY_PLAN_PROBE_MAX_FOLDS=2
# Every file here is scanned for, so no value in it can leave in a probe.
FACTORY_SECRETS_DIR="${FACTORY_SECRETS_DIR:-$HOME/drafto-secrets}"
case "$FACTORY_SECRETS_DIR" in "~/"*) FACTORY_SECRETS_DIR="$HOME/${FACTORY_SECRETS_DIR#\~/}" ;; esac

# ── Plan size estimate + factory-oversize label (ADR-0083) ─────────────────
# Every plan carries a size estimate and a marker. When its estimate of the
# lines the PR adds is at least FACTORY_PLAN_OVERSIZE_LINES, bash adds the
# factory-oversize label; a replan below it removes the label again. 0 stops
# the labelling. A bad value warns and falls back to the default.
FACTORY_PLAN_OVERSIZE_LINES="${FACTORY_PLAN_OVERSIZE_LINES:-1500}"
if ! [[ "$FACTORY_PLAN_OVERSIZE_LINES" =~ ^(0|[1-9][0-9]{0,6})$ ]]; then
  echo "WARNING: invalid FACTORY_PLAN_OVERSIZE_LINES='$FACTORY_PLAN_OVERSIZE_LINES'; defaulting to 1500" >&2
  FACTORY_PLAN_OVERSIZE_LINES=1500
fi
OVERSIZE_LABEL="factory-oversize"
# The oversize hold (ADR-0103): --implement sends a card that hasn't started,
# whose approved plan estimates at least FACTORY_PLAN_OVERSIZE_LINES, back to
# Plan Review unless the operator added oversize-approved (oversize_hold).
# FACTORY_OVERSIZE_HOLD=0, or FACTORY_PLAN_OVERSIZE_LINES=0, turns it off. A bad
# value warns and falls back to 1.
FACTORY_OVERSIZE_HOLD="${FACTORY_OVERSIZE_HOLD:-1}"
case "$FACTORY_OVERSIZE_HOLD" in
  0|1) ;;
  *) echo "WARNING: invalid FACTORY_OVERSIZE_HOLD='$FACTORY_OVERSIZE_HOLD'; defaulting to 1" >&2
     FACTORY_OVERSIZE_HOLD=1 ;;
esac
OVERSIZE_APPROVED_LABEL="oversize-approved"

# ── /split: the factory files a plan's Proposed split (ADR-0104) ───────────
# The operator comments `/split`, alone, on a Plan Review card. The replan
# sweep then files the plan's Proposed split as sub-cards instead of
# replanning (split_card): a splitter run with no tools writes each part's
# issue body, and bash checks every body against the spec gate before it files
# any. 0 turns it off; a `/split` comment is then ordinary feedback for the
# planner. A bad value warns and falls back to 1.
FACTORY_SPLIT="${FACTORY_SPLIT:-1}"
case "$FACTORY_SPLIT" in
  0|1) : ;;
  *) echo "WARNING: invalid FACTORY_SPLIT='$FACTORY_SPLIT'; defaulting to 1" >&2
     FACTORY_SPLIT=1 ;;
esac
SPLIT_LABEL="factory-split"

# ── Follow-up issues (ADR-0114) ────────────────────────────────────────────
# Any factory stage can end its output with a BEGIN/END DRAFTO FOLLOWUP block
# proposing a new factory issue; bash files it (followup_file_from_output)
# after the same checks a /split sub-card meets, in Backlog. 0 turns it off:
# a proposal is then only in the log. A bad value warns and falls back to 1.
FACTORY_FOLLOWUP="${FACTORY_FOLLOWUP:-1}"
case "$FACTORY_FOLLOWUP" in
  0|1) : ;;
  *) echo "WARNING: invalid FACTORY_FOLLOWUP='$FACTORY_FOLLOWUP'; defaulting to 1" >&2
     FACTORY_FOLLOWUP=1 ;;
esac

# ── Pre-In-Test verification, the "Testing" column (ADR-0053) ─────────────
# Off by default. With FACTORY_VERIFY=1 a converged In Review card moves to
# Testing instead of In Test: the scenario is written and the betas dispatched
# there, the verification lanes run (the shell lane, scripts/lib/verify-lane.mjs,
# and the browser runner's `verify` kind, run by --browser), and the card moves
# on to In Test with one deterministic report comment.
# Verification is evidence, never a gate: the hold cap bounds the stay, and a
# FAIL verdict changes nothing but the report. With the switch off the Testing
# sweep only drains: any card found there is promoted at once, so switching off
# is a rollback, not a strand. Validated like the CodeRabbit knobs: a bad value
# warns and falls back to its default.
FACTORY_VERIFY="${FACTORY_VERIFY:-0}"
if [[ "$FACTORY_VERIFY" != "0" && "$FACTORY_VERIFY" != "1" ]]; then
  echo "WARNING: invalid FACTORY_VERIFY='$FACTORY_VERIFY'; defaulting to 0" >&2
  FACTORY_VERIFY=0
fi
# Which lanes run, as a comma list of shell|browser|device. Unknown words are
# dropped with a warning; the list is re-joined with commas so
# verify_lane_enabled can match ",word," exactly. Only an unset list gets the
# default (`-`, not `:-`): set it empty to run no lanes at all (the scenario
# and betas still move to Testing, and the card promotes on the next sweep).
# The device lane (ADR-0106) is not in the default: it runs only when it is
# listed here AND FACTORY_VERIFY_DEVICE=1.
FACTORY_VERIFY_LANES="${FACTORY_VERIFY_LANES-shell,browser}"
_vl_out=""
_vl_rest="$FACTORY_VERIFY_LANES,"
while [[ -n "$_vl_rest" ]]; do
  _vl_word="${_vl_rest%%,*}"
  _vl_rest="${_vl_rest#*,}"
  _vl_word="${_vl_word// /}"
  [[ -n "$_vl_word" ]] || continue
  case "$_vl_word" in
    shell|browser|device) [[ ",$_vl_out," == *",$_vl_word,"* ]] || _vl_out="${_vl_out:+$_vl_out,}$_vl_word" ;;
    *) echo "WARNING: unknown FACTORY_VERIFY_LANES entry '$_vl_word'; ignoring it" >&2 ;;
  esac
done
FACTORY_VERIFY_LANES="$_vl_out"
unset _vl_out _vl_rest _vl_word
# Canary: when set, only issues carrying this label enter Testing. A label the
# membership test can't match exactly (a comma, a newline, leading or trailing
# blanks) turns verification OFF rather than falling back to "every issue": a
# typo in a canary must narrow the blast radius, never widen it.
FACTORY_VERIFY_ONLY_LABEL="${FACTORY_VERIFY_ONLY_LABEL:-}"
_vl_re='^[^[:space:][:cntrl:],]([^,[:cntrl:]]*[^[:space:][:cntrl:],])?$'
if [[ -n "$FACTORY_VERIFY_ONLY_LABEL" ]] && ! [[ "$FACTORY_VERIFY_ONLY_LABEL" =~ $_vl_re ]]; then
  echo "WARNING: invalid FACTORY_VERIFY_ONLY_LABEL='$FACTORY_VERIFY_ONLY_LABEL'; turning verification off" >&2
  FACTORY_VERIFY=0
fi
unset _vl_re
# Minutes a card may spend in Testing before it is promoted whatever its lanes
# are doing; per-run cap and per-commit attempts for the shell lane (Wave 5A);
# hand-backs to In Review per commit for open review threads (0 = never bounce
# on threads); minutes the lanes wait for a per-commit Vercel preview (5A/5B).
FACTORY_VERIFY_HOLD_MAX_MIN="${FACTORY_VERIFY_HOLD_MAX_MIN:-60}"
FACTORY_VERIFY_SHELL_TIMEOUT_MIN="${FACTORY_VERIFY_SHELL_TIMEOUT_MIN:-30}"
FACTORY_VERIFY_MAX_ATTEMPTS="${FACTORY_VERIFY_MAX_ATTEMPTS:-2}"
FACTORY_VERIFY_BOUNCE_MAX="${FACTORY_VERIFY_BOUNCE_MAX:-2}"
FACTORY_VERIFY_PREVIEW_WAIT_MIN="${FACTORY_VERIFY_PREVIEW_WAIT_MIN:-10}"
# No leading zeros (bash arithmetic reads "08" as invalid octal); a garbage cap
# would reach verify-decide.mjs as NaN and count as already expired.
for _vk in FACTORY_VERIFY_HOLD_MAX_MIN:60 FACTORY_VERIFY_SHELL_TIMEOUT_MIN:30 \
    FACTORY_VERIFY_MAX_ATTEMPTS:2 FACTORY_VERIFY_PREVIEW_WAIT_MIN:10; do
  _vk_name="${_vk%%:*}"
  _vk_default="${_vk##*:}"
  if ! [[ "${!_vk_name}" =~ ^[1-9][0-9]*$ ]]; then
    echo "WARNING: invalid $_vk_name='${!_vk_name}'; defaulting to $_vk_default" >&2
    printf -v "$_vk_name" '%s' "$_vk_default"
  fi
done
unset _vk _vk_name _vk_default
if ! [[ "$FACTORY_VERIFY_BOUNCE_MAX" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "WARNING: invalid FACTORY_VERIFY_BOUNCE_MAX='$FACTORY_VERIFY_BOUNCE_MAX'; defaulting to 2" >&2
  FACTORY_VERIFY_BOUNCE_MAX=2
fi
# The Vercel "Protection Bypass for Automation" secret, as
# VERCEL_AUTOMATION_BYPASS_SECRET=… in a mode-600 file. Only the shell lane's
# curl wrapper reads it (5A), and only against per-commit previews; the report
# scans lane output for it. Read by node, never sourced into this shell. Never
# created by `vercel curl`, which mints one silently (runbook).
FACTORY_VERIFY_BYPASS_FILE="${FACTORY_VERIFY_BYPASS_FILE:-$HOME/drafto-secrets/vercel-bypass.env}"
case "$FACTORY_VERIFY_BYPASS_FILE" in "~/"*) FACTORY_VERIFY_BYPASS_FILE="$HOME/${FACTORY_VERIFY_BYPASS_FILE#\~/}" ;; esac
# Opt-in shell-lane capabilities (ADR-0073), each off unless exactly 1:
# FACTORY_DEV_INSPECT gives a run bin/dev-inspect (read-only checks of the
# factory account's data on the dev project), FACTORY_VERIFY_LIVE_TESTS gives it
# bin/live-tests (one dev live test at the PR head, names and outcomes only).
# Both read the dev service-role key (FACTORY_BROWSER_SIGNIN_KEY_FILE) in their
# own process; the session never sees it.
FACTORY_DEV_INSPECT="${FACTORY_DEV_INSPECT:-0}"
FACTORY_VERIFY_LIVE_TESTS="${FACTORY_VERIFY_LIVE_TESTS:-0}"
for _vk in FACTORY_DEV_INSPECT FACTORY_VERIFY_LIVE_TESTS; do
  if [[ "${!_vk}" != "0" && "${!_vk}" != "1" ]]; then
    echo "WARNING: invalid $_vk='${!_vk}'; defaulting to 0" >&2
    printf -v "$_vk" '%s' 0
  fi
done
unset _vk
# The device lane (ADR-0106, scripts/lib/device-lane.mjs): a dev build of the
# PR head on a headless Android emulator and an iOS simulator, as evidence.
# Off unless FACTORY_VERIFY_DEVICE is exactly 1 AND `device` is in
# FACTORY_VERIFY_LANES. A run holds its Testing card until it is over, so the
# verification report carries its results (ADR-0113): never longer than
# FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN from the start of the round (never shorter
# than FACTORY_VERIFY_HOLD_MAX_MIN), when the card is promoted and the run
# stopped. FACTORY_VERIFY_DEVICE_WAIT_MIN (ADR-0106 decision 6) is ignored.
# FACTORY_DEVICE_ACCOUNT_FILE is the lane's own dev account (mode 600, read by
# device-lane.mjs); bash only hands its path to the report's secret scan. The
# lane's other knobs (FACTORY_DEVICE_*) are read by device-lane.mjs itself.
FACTORY_VERIFY_DEVICE="${FACTORY_VERIFY_DEVICE:-0}"
if [[ "$FACTORY_VERIFY_DEVICE" != "0" && "$FACTORY_VERIFY_DEVICE" != "1" ]]; then
  echo "WARNING: invalid FACTORY_VERIFY_DEVICE='$FACTORY_VERIFY_DEVICE'; defaulting to 0" >&2
  FACTORY_VERIFY_DEVICE=0
fi
FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN="${FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN:-300}"
if ! [[ "$FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN='$FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN'; defaulting to 300" >&2
  FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN=300
fi
if [[ -n "${FACTORY_VERIFY_DEVICE_WAIT_MIN:-}" ]]; then
  echo "WARNING: FACTORY_VERIFY_DEVICE_WAIT_MIN is deprecated and ignored; the device lane holds a Testing card until its run is over, up to FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN (ADR-0113)" >&2
fi
FACTORY_DEVICE_ACCOUNT_FILE="${FACTORY_DEVICE_ACCOUNT_FILE:-}"
case "$FACTORY_DEVICE_ACCOUNT_FILE" in "~/"*) FACTORY_DEVICE_ACCOUNT_FILE="$HOME/${FACTORY_DEVICE_ACCOUNT_FILE#\~/}" ;; esac
# Exported for the lane modules (verify-lane.mjs reads the switch as its kill
# switch, like coderabbit-cli.mjs reads FACTORY_CR_CLI).
export FACTORY_VERIFY FACTORY_VERIFY_LANES FACTORY_VERIFY_ONLY_LABEL FACTORY_VERIFY_HOLD_MAX_MIN \
  FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN FACTORY_VERIFY_SHELL_TIMEOUT_MIN FACTORY_VERIFY_MAX_ATTEMPTS FACTORY_VERIFY_BOUNCE_MAX \
  FACTORY_VERIFY_PREVIEW_WAIT_MIN FACTORY_VERIFY_BYPASS_FILE FACTORY_DEV_INSPECT \
  FACTORY_VERIFY_LIVE_TESTS
# Failed attempts to post one commit's verification report: the promotion's own
# plus three In Test sweep retries, spaced VERIFY_REPORT_RETRY_STEP_MIN apart
# (10, 20 and 30 minutes after the report was composed), so a GitHub outage of
# half an hour doesn't lose it. After that the body stays on disk for the
# operator.
VERIFY_REPORT_POST_MAX=4
VERIFY_REPORT_RETRY_STEP_MIN=10

# Where the operator's primary checkout lives and the dedicated, persistent
# build roots the beta lanes run in — PRIMARY_CHECKOUT_ROOT,
# BETA_MOBILE_ROOT and BETA_DESKTOP_ROOT — are defined in
# scripts/lib/beta-build-root.sh, sourced just after the EXIT trap below. That
# lib is shared with nightly-support.sh, which ships merged support fixes into
# the SAME roots (ADR-0042), so the defaults and the root lock live in one place.
# The build roots are DEDICATED and disposable: they are hard-reset to the commit
# being built and must never be the primary checkout or this checkout.

# ── Args ────────────────────────────────────────────────────────────────────
MODE_PLAN=0
MODE_IMPLEMENT=0
MODE_RELEASE=0
MODE_WATCH=0
MODE_BROWSER=0
USAGE_READOUT=0
PHASE="A"
DRY_RUN=0
usage() {
  cat <<EOF
Usage: $0 (--plan | --implement | --release | --watch | --browser | --usage-readout) [--phase <A|B|C|D>] [--dry-run]

Exactly one of --plan, --implement, --release, --watch, --browser is required.

  --plan       Ready → Plan Review (or Blocked). Real work in every phase.
  --implement  In Progress → In Review. Phase A: stub comment only.
               Phase B+: worktree + Claude + PR + parity post-check.
  --watch      In Review → In Test. Phase B+: CI/preview poll + fix loop.
               FACTORY_VERIFY=1: via the Testing column (ADR-0053).
  --release    Approved → Released. Phase B+: migration gate + squash-merge.
  --browser    Web runs in Chrome (ADR-0051). Phase B+, FACTORY_BROWSER=1.
               Runs one of the candidates --watch found, after --release:
               Testing's verify lane first (ADR-0053), then In Test's run,
               then plan-stage probes (ADR-0071, FACTORY_PLAN_PROBE=1).
  --usage-readout  The weekly hosting-usage readout (ADR-0093): a read-only
               browser run on the Vercel and Supabase usage dashboards, posted
               to Drafto. Runs under --browser's lock, so never at the same
               time as a browser run. Its own launchd job, Sunday evening.
  --phase X    Override the phase advertised to Claude (default: A).
  --dry-run    Build context bundles and print them; no board / issue
               mutations and no Claude invocation. Useful for golden-run
               testing.
EOF
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan) MODE_PLAN=1; shift ;;
    --implement) MODE_IMPLEMENT=1; shift ;;
    --release) MODE_RELEASE=1; shift ;;
    --watch) MODE_WATCH=1; shift ;;
    --browser) MODE_BROWSER=1; shift ;;
    --usage-readout) MODE_BROWSER=1; USAGE_READOUT=1; shift ;;
    --phase)
      if [[ -z "${2:-}" || "${2:0:2}" == "--" ]]; then
        echo "ERROR: --phase requires a value (A|B|C|D)" >&2
        usage >&2
        exit 2
      fi
      PHASE="$2"
      shift 2
      ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

MODE_COUNT=$((MODE_PLAN + MODE_IMPLEMENT + MODE_RELEASE + MODE_WATCH + MODE_BROWSER))
if [[ "$MODE_COUNT" -eq 0 ]]; then
  echo "ERROR: must specify exactly one of --plan, --implement, --release, --watch, --browser." >&2
  usage >&2
  exit 2
fi
if [[ "$MODE_COUNT" -gt 1 ]]; then
  echo "ERROR: --plan / --implement / --release / --watch / --browser are mutually exclusive." >&2
  echo "       Run the launchd entry as multiple sequential invocations." >&2
  exit 2
fi
case "$PHASE" in
  A|B|C|D) ;;
  *) echo "ERROR: --phase must be one of A, B, C, D (got '$PHASE')" >&2; exit 2 ;;
esac

if [[ "$MODE_PLAN" -eq 1 ]]; then MODE_NAME="plan"
elif [[ "$MODE_IMPLEMENT" -eq 1 ]]; then MODE_NAME="implement"
elif [[ "$MODE_RELEASE" -eq 1 ]]; then MODE_NAME="release"
elif [[ "$MODE_BROWSER" -eq 1 ]]; then MODE_NAME="browser"
else MODE_NAME="watch"
fi

# ── Allowlist env (single source of truth, shared with support-agent.sh) ────
# The factory uses the same secrets file because the household autopilot
# (allowlisted reporters can advance state via email) is the support-agent's
# territory — keeping one allowlist avoids drift.
if [[ -f "$HOME/drafto-secrets/support-env.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/drafto-secrets/support-env.sh"
fi
SUPPORT_ALLOWLIST="${SUPPORT_ALLOWLIST:-jakub@anderwald.info,joanna@anderwald.info}"
# The support agent's state file. The support-forward gate reads the reporter
# email recorded there (gate_support_forwards, ADR-0066). It lives in the
# PRIMARY checkout, which support-agent.sh runs from, not under $REPO_ROOT: the
# factory runs from its own volume (ADR-0060), and that checkout's logs/ has no
# support-state.json, so the default path would read an empty state. Read only.
# A launchd plist doesn't expand `~`, so a leading `~/` is expanded here, as for
# the other path overrides. Otherwise the gate's -r test fails and the
# recorded-reporter check is silently skipped.
SUPPORT_STATE_FILE="${DRAFTO_SUPPORT_STATE_FILE:-$HOME/code/drafto/logs/support-state.json}"
case "$SUPPORT_STATE_FILE" in "~/"*) SUPPORT_STATE_FILE="$HOME/${SUPPORT_STATE_FILE#\~/}" ;; esac
ADMIN_EMAIL="${SUPPORT_ADMIN_EMAIL:-jakub@anderwald.info}"
OAUTH_FILE="$HOME/drafto-secrets/zoho-oauth.json"
OAUTH_USER_EMAIL=""
if [[ -f "$OAUTH_FILE" ]]; then
  OAUTH_USER_EMAIL=$(jq -r '.primary_email // empty' "$OAUTH_FILE" 2>/dev/null || echo "")
fi
OAUTH_USER_EMAIL="${OAUTH_USER_EMAIL:-support@drafto.eu}"

# ── Paths, logs, lock ───────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# Every gh call in this script, in $(…) and in the sourced lib/*.sh included,
# goes through this function, so none can hang a tick past
# FACTORY_GH_TIMEOUT_SEC. run-with-timeout.mjs runs the real binary from PATH
# with stdio inherited, SIGTERMs it at the cap (gh is a Go program: TERM ends
# it, SIGALRM wouldn't) and exits 124, which every caller already handles as
# a failed gh call. The warning names only the subcommand: later args can
# carry issue bodies. Use `type -P gh`, not `command -v gh`, to test for the
# binary: the function makes the latter always succeed.
gh() {
  local rc=0
  node "$SCRIPT_DIR/lib/run-with-timeout.mjs" "$FACTORY_GH_TIMEOUT_SEC" gh "$@" || rc=$?
  if [[ $rc -eq 124 ]]; then
    echo "WARNING: gh ${1:-} ${2:-} timed out after ${FACTORY_GH_TIMEOUT_SEC}s" >&2
  fi
  return $rc
}
# The In Test scenario writer's prompt. Defined here (not only inside --watch) so
# intest_handoff can reference it without tripping `set -u`. A missing file
# degrades to the deterministic fallback comment rather than failing the mode —
# the CI fix loop must keep running even if this stage's prompt is absent.
INTEST_PROMPT_FILE="$SCRIPT_DIR/factory-intest-prompt.md"
REVIEW_PROMPT_FILE="$SCRIPT_DIR/factory-review-prompt.md"
BROWSER_PROMPT_FILE="$SCRIPT_DIR/factory-browser-prompt.md"
USAGE_PROMPT_FILE="$SCRIPT_DIR/factory-usage-prompt.md"
VERIFY_PROMPT_FILE="$SCRIPT_DIR/factory-verify-prompt.md"
umask 077
LOG_DIR="$REPO_ROOT/logs/factory"
FOLLOWUP_PENDING_DIR="$LOG_DIR/followups/pending"
mkdir -p "$LOG_DIR"
# The preview sign-in lease, shared by browser_run's mint and the verification
# shell lane's (passed to verify-lane.mjs start). See FACTORY_SIGNIN_LEASE_SEC.
SIGNIN_LEASE_FILE="$LOG_DIR/factory-signin.lease"
# The plan-stage probes' staging and evidence dirs, one per probe id (inside
# the repo, so the planner writes there with no extra directory access).
PLAN_PROBE_ROOT="$LOG_DIR/plan-probe"
# The owner browser_run took the lease as, while it holds it (cleanup() gives
# it back if this process exits mid-run).
BROWSER_SIGNIN_LEASE_OWNER=""
# The admin account's own lease (ADR-0073): Supabase keeps one live magic-link
# token per user, so each account gets a lease of its own. Only browser_run
# mints for the admin.
ADMIN_SIGNIN_LEASE_FILE="$LOG_DIR/factory-signin-admin.lease"
BROWSER_ADMIN_LEASE_OWNER=""
LOG_FILE="$LOG_DIR/factory-agent-$MODE_NAME-$(date +%Y-%m-%d).log"
touch "$LOG_FILE"
chmod 600 "$LOG_FILE"
find "$LOG_DIR" -type f -name 'factory-agent-*.log' -mtime +30 -delete 2>/dev/null || true
# Beta-lane artefacts are scoped per dispatch (beta-lane-<lane>-<issue>-<sha12>.log
# and its .exit), so a new pair appears for every commit of every card and they
# would otherwise accumulate without bound. Rotated on the same 30-day window —
# well beyond FACTORY_LANE_STALE_MIN, so a live lane's files are never reaped.
# Reap the bulky logs at 30 days but keep the tiny .exit markers for 90: the
# outcome check reads "no .exit" as "still building / died", so deleting one out
# from under a lane still listed in intestBetaLanes would retroactively turn a
# succeeded build into a failure and rebuild it.
find "$LOG_DIR" -type f -name 'beta-lane-*.log' -mtime +30 -delete 2>/dev/null || true
find "$LOG_DIR" -type f -name 'beta-lane-*.log.exit' -mtime +90 -delete 2>/dev/null || true
# CodeRabbit CLI run dirs (events, stderr, exit.json — one per background review,
# ADR-0036). Deliberately NOT rotated here: coderabbit-cli.mjs housekeeping reaps
# them on its own 30-day window every --watch tick, and it is the one place that
# knows which dir still belongs to the in-flight run. A second sweep here would
# be a second retention rule to keep in step with that one.
CR_CLI_RUN_ROOT="$LOG_DIR/cr-cli"
# Detached implement run dirs (ADR-0085): reaped by implement-lane.mjs
# housekeeping on --implement ticks, which knows which ones the ledger holds.
IMPLEMENT_RUN_ROOT="$LOG_DIR/implement"
# Browser-runner run dirs (runner output, the guard's state, screenshots) and the
# guard's per-session decision logs (ADR-0051), on the same 30-day window.
find "$LOG_DIR/browser" -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} + 2>/dev/null || true
find "$LOG_DIR/browser-guard" -type f -name '*.jsonl' -mtime +30 -delete 2>/dev/null || true
# Verification reports and the scenario copies they were composed from (ADR-0053),
# same window. Only the report-* files at the top of logs/factory/verify: the
# shell lane's run dirs below it are reaped by its own housekeeping.
find "$LOG_DIR/verify" -maxdepth 1 -type f -name 'report-*' -mtime +30 -delete 2>/dev/null || true
# The scenario writer's stored PR diffs (ADR-0082), <issue>-<sha12>.diff and
# .json. A merged card's go at once (release_slot_and_worktree), and a card's
# older ones whenever a new scenario lands; this window catches abandoned cards.
SCENARIO_DIFF_DIR="$LOG_DIR/scenario"
find "$SCENARIO_DIFF_DIR" -maxdepth 1 -type f \( -name '*.diff' -o -name '*.json' -o -name '*.json.tmp' \) -mtime +30 -delete 2>/dev/null || true
# (Build-root locks live at "<root>.lock" beside the root itself, not in
# $LOG_DIR, and are reaped by the pid check in ensure_beta_build_root.)

# Per-mode lock. Portable PID-file lock (macOS does not ship flock). Stale
# locks (PID no longer alive) are reaped automatically — matches the pattern
# in support-agent.sh.
LOCK_FILE="$REPO_ROOT/logs/factory-$MODE_NAME.lock"
if [[ -f "$LOCK_FILE" ]]; then
  EXISTING_PID=$(cat "$LOCK_FILE" 2>/dev/null || echo "")
  if [[ -n "$EXISTING_PID" ]] && kill -0 "$EXISTING_PID" 2>/dev/null; then
    echo "[$(date '+%H:%M:%S')] Another factory-agent --$MODE_NAME run is in progress (pid=$EXISTING_PID), exiting." \
      | tee -a "$LOG_FILE"
    exit 0
  fi
  rm -f "$LOCK_FILE"
fi
echo "$$" > "$LOCK_FILE"

STATE_FILE="$REPO_ROOT/logs/factory-state.json"
# The release train's own state (scripts/lib/release-train-state.mjs). --release
# only reads it, for the open Release issue's number in the On Beta comment.
RELEASE_TRAIN_STATE_FILE="$REPO_ROOT/logs/release-train.json"
# Browser-run candidates: written by --watch, read by --browser, which the loop
# runs after --release so a browser session never delays a merge. One
# "<kind>:<issue>:<pr>:<sha40>" line each: `verify` lines from the Testing
# sweep (the browser lane, ADR-0053) first, then `intest` lines from the In
# Test sweep (ADR-0051). --browser still reads a bare "<issue>:<pr>:<sha40>"
# line, the format before ADR-0053, as intest.
BROWSER_CANDIDATES_FILE="$REPO_ROOT/logs/factory-browser-candidates"
# The Testing sweep's verify candidates for this tick (verify_browser_work).
# Their own variable, because the In Test sweep, which runs after the Testing
# sweep, starts BROWSER_CANDIDATES afresh; browser_write_candidates merges the
# two, verify first.
VERIFY_BROWSER_CANDIDATES=""

cd "$REPO_ROOT"

log() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG_FILE"; }
# log() writes to stdout, so a function whose stdout is CAPTURED by the caller
# (command substitution) must use this instead — otherwise its log lines end up
# inside the captured value and corrupt it (e.g. a JSON payload).
# For functions whose STDOUT is captured by the caller: write straight to
# $LOG_FILE and nowhere else.
#
# Not log() — that tees to stdout, so its output landed inside the captured
# value (a JSON payload, a path) and corrupted it. Not stderr either: call sites
# vary in whether they redirect stderr into $LOG_FILE, so anything written there
# is double-logged at some and lost entirely at others (--release's
# ensure_beta_build_root had no redirect at all). One destination, always.
logerr() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" >>"$LOG_FILE" 2>/dev/null || true; }

# worktree_cli_error <stderr-file> — append worktree-cli's captured stderr to
# the log, delete the file, and echo the first line of its {"error": …} message
# so the timestamped ERROR line names the real cause (e.g. git refusing to run
# on an unaccepted Xcode license) instead of a bare "worktree add failed".
worktree_cli_error() {
  local f="$1" msg
  cat "$f" >>"$LOG_FILE" 2>/dev/null || true
  msg=$(tail -n 1 "$f" 2>/dev/null | jq -r '.error // empty' 2>/dev/null | head -n 1 | cut -c1-300)
  rm -f "$f"
  echo "${msg:-no detail}"
}

# ── Failure notification (mirrors support-agent.sh) ─────────────────────────
cleanup() {
  local exit_code=$?
  rm -f "$LOCK_FILE"
  # A --browser run killed between its mint and the runner's end: give the
  # sign-in lease back now rather than leave the shell lane waiting it out.
  # Owner-checked, inline (no function call: this runs on any early exit too),
  # and never able to change the exit code.
  if [[ -n "${BROWSER_SIGNIN_LEASE_OWNER:-}" ]]; then
    node "$SCRIPT_DIR/lib/browser-signin.mjs" release --lease-file "$SIGNIN_LEASE_FILE" \
      --owner "$BROWSER_SIGNIN_LEASE_OWNER" >>"$LOG_FILE" 2>&1 || true
  fi
  if [[ -n "${BROWSER_ADMIN_LEASE_OWNER:-}" ]]; then
    node "$SCRIPT_DIR/lib/browser-signin.mjs" release --lease-file "$ADMIN_SIGNIN_LEASE_FILE" \
      --owner "$BROWSER_ADMIN_LEASE_OWNER" >>"$LOG_FILE" 2>&1 || true
  fi
  if [[ $exit_code -ne 0 ]]; then
    log "ERROR: factory-agent --$MODE_NAME exiting with code $exit_code"
    # IMPORTANT: the regex intentionally drops any line that lacks a
    # `[HH:MM:SS]` log() prefix — including any JSON bundles printed in
    # --dry-run mode, which contain issue bodies / customer emails (PII).
    # Don't loosen this filter without redacting bundle contents first.
    local sanitized_log
    sanitized_log=$(grep -E '^\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]' "$LOG_FILE" 2>/dev/null | tail -20 \
      || echo "No log available")
    if type -P gh &>/dev/null; then
      gh issue create \
        --repo JakubAnderwald/drafto \
        --title "factory-agent --$MODE_NAME failed ($(date +%Y-%m-%d))" \
        --label "factory-failure" \
        --body "$(cat <<EOF
The Drafto dark-factory agent (mode: \`--$MODE_NAME\`, phase: \`$PHASE\`) exited with code \`$exit_code\` on $(date '+%Y-%m-%d at %H:%M:%S').

### Script log (timestamped entries only)

\`\`\`
$sanitized_log
\`\`\`

Full log on the Mac mini: \`logs/factory/factory-agent-$MODE_NAME-$(date +%Y-%m-%d).log\` (gitignored).

See \`docs/operations/factory-runbook.md\` for triage steps.
EOF
        )" 2>/dev/null || log "WARNING: failed to file factory-failure issue"
    else
      log "WARNING: gh CLI unavailable, no failure issue filed"
    fi
  fi
}
trap cleanup EXIT

# Beta build roots: copy_worktree_env, seed_worktree_node_modules,
# run_pnpm_install, ensure_beta_build_root, claim_beta_build_root,
# release_beta_build_root and the root paths. Its caller contract (REPO_ROOT,
# SCRIPT_DIR, LOG_FILE, INSTALL_TIMEOUT_SEC, log, logerr) is satisfied above.
# Sourced after the trap so a missing lib still files a factory-failure issue.
# shellcheck source=lib/beta-build-root.sh
source "$SCRIPT_DIR/lib/beta-build-root.sh"

START_TIME=$(date +%s)
log "=== factory-agent --$MODE_NAME run started (phase=$PHASE, dry-run=$DRY_RUN) ==="

# ── Pre-flight: required CLIs ───────────────────────────────────────────────
# type -P, not command -v: the gh() wrapper would satisfy command -v even with
# the gh binary missing.
for required in gh jq node; do
  if ! type -P "$required" >/dev/null 2>&1; then
    log "ERROR: $required not on PATH (PATH=$PATH)"
    exit 1
  fi
done
# --plan invokes Claude per Ready card. --implement Phase A doesn't.
if [[ "$MODE_PLAN" -eq 1 && "$DRY_RUN" -eq 0 ]] && ! command -v claude >/dev/null 2>&1; then
  log "ERROR: --plan requires the claude CLI on PATH"
  exit 1
fi
if [[ "$MODE_BROWSER" -eq 1 && "$DRY_RUN" -eq 0 && "$FACTORY_BROWSER" == "1" ]] && ! command -v claude >/dev/null 2>&1; then
  log "ERROR: --browser requires the claude CLI on PATH"
  exit 1
fi

# ── Pause check ─────────────────────────────────────────────────────────────
# `state-cli factory:paused?` exits 0 when paused; flip the bash sense so the
# guard reads naturally. Exit 0 silently (NOT non-zero) so the failure trap
# doesn't file a bogus issue — pause is an explicit operator action, not a
# fault.
if node "$SCRIPT_DIR/lib/state-cli.mjs" factory:paused? --state-file "$STATE_FILE" 2>/dev/null; then
  PAUSE_JSON=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:status --state-file "$STATE_FILE" 2>/dev/null || echo "{}")
  REASON=$(echo "$PAUSE_JSON" | jq -r '.pausedReason // empty' 2>/dev/null || echo "")
  UNTIL=$(echo "$PAUSE_JSON" | jq -r '.pausedUntil // empty' 2>/dev/null || echo "")
  log "Factory is paused${REASON:+ (reason: $REASON)}${UNTIL:+ (until: $UNTIL)}; exiting."
  exit 0
fi

# ── Phase / mode gates ──────────────────────────────────────────────────────
# Phase A: --release and --watch are no-ops (plan-only observation phase).
# --implement falls through to its Phase A stub body below.
if [[ "$PHASE" == "A" && ( "$MODE_RELEASE" -eq 1 || "$MODE_WATCH" -eq 1 || "$MODE_BROWSER" -eq 1 ) ]]; then
  log "Phase A: --$MODE_NAME is a no-op (gated until Phase B)"
  log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi
# --release runs at Phase B+ (the real engine lives further down). At Phase A it
# already no-op'd at the gate above. The factory's merge autonomy stays bounded
# by the human Approved drag (ADR-0026): --release only ever acts on cards a
# human (or an allowlisted reporter) has already moved to Approved.

# ── Project board lookup ────────────────────────────────────────────────────
# Cache the projectId in the env so child `factory-project.mjs` invocations
# don't repeat the lookup (factory-project.mjs reads FACTORY_PROJECT_ID).
# The usage readout (ADR-0093) never touches the board, so a GitHub hiccup here
# mustn't cost it its weekly slot.
if [[ -z "${FACTORY_PROJECT_ID:-}" && "$USAGE_READOUT" -eq 0 ]]; then
  if ! PROJECT_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" find-project 2>>"$LOG_FILE"); then
    # Transient lookup failures shouldn't file a noise issue. Skip this tick.
    log "WARNING: factory-project find-project failed (transient?); skipping this --$MODE_NAME tick"
    exit 0
  fi
  if [[ -z "$PROJECT_JSON" || "$PROJECT_JSON" == "null" ]]; then
    log "ERROR: Project v2 board not found. Run scripts/setup-factory-board.sh first."
    exit 1
  fi
  FACTORY_PROJECT_ID=$(echo "$PROJECT_JSON" | jq -r '.projectId')
  export FACTORY_PROJECT_ID
  log "Resolved project board: $(echo "$PROJECT_JSON" | jq -r '.projectUrl') (id=$FACTORY_PROJECT_ID)"
fi

# ── Helpers ─────────────────────────────────────────────────────────────────

# card_opted_out <labels-csv> — is a card out of the factory's hands? Prints
# the reason and returns 0 for `factory-pause` (the operator's per-card kill
# switch), `driver:interactive` (an interactive Claude Code session owns the
# card, scripts/drive-issue.mjs, ADR-0091) or `release-train` (a Release issue:
# scripts/release-train.sh drives it, and on it Approved means production, not
# merge); prints nothing and returns 1 otherwise. Every mode that walks a
# column skips such a card, and a detached implement run that ends meanwhile is
# held, not collected. The release-train skip doesn't depend on FACTORY_TRAIN:
# a Release issue left on the board after the train is switched off must still
# never be planned, implemented or merged as a card.
card_opted_out() {
  if [[ ",$1," == *",factory-pause,"* ]]; then
    echo "factory-pause label set"; return 0
  fi
  if [[ ",$1," == *",driver:interactive,"* ]]; then
    echo "driver:interactive label set — an interactive session owns it"; return 0
  fi
  if [[ ",$1," == *",release-train,"* ]]; then
    echo "release-train label set — a Release issue, driven by scripts/release-train.sh"; return 0
  fi
  return 1
}

# Status field option name (board side) → status:* label name (issue side).
# Used by transition_status so a board move always co-emits the matching
# label as a transition side-effect (observability, per the proposal).
status_label_for() {
  case "$1" in
    Ready)         echo "status:ready" ;;
    Planning)      echo "status:planning" ;;
    "Plan Review") echo "status:plan-review" ;;
    "In Progress") echo "status:in-progress" ;;
    "In Review")   echo "status:in-review" ;;
    Testing)       echo "status:testing" ;;
    "In Test")     echo "status:in-test" ;;
    Approved)      echo "status:approved" ;;
    "On Beta")     echo "status:on-beta" ;;
    Releasing)     echo "status:releasing" ;;
    Released)      echo "status:released" ;;
    Blocked)       echo "status:blocked" ;;
    *)             echo "" ;;
  esac
}

# All status:* labels — needed so transition_status can strip the previous
# label without knowing which one it was.
ALL_STATUS_LABELS="status:ready,status:planning,status:plan-review,status:in-progress,status:in-review,status:testing,status:in-test,status:approved,status:on-beta,status:releasing,status:released,status:blocked"

# transition_status <item-id> <issue-number> <new-status>
#
# Sets the board Status field AND swaps the issue's status:* label. The two
# writes are not atomic (GitHub's API doesn't give us a transaction), but
# the board write happens first — if the label write fails, a subsequent
# tick can re-emit the label without re-doing the board work.
transition_status() {
  local item_id="$1"
  local issue_num="$2"
  local new_status="$3"
  local new_label
  new_label=$(status_label_for "$new_status")
  if [[ -z "$new_label" ]]; then
    log "ERROR: transition_status: unknown status '$new_status'"
    return 1
  fi
  if ! node "$SCRIPT_DIR/lib/factory-project.mjs" set-status \
      --item-id "$item_id" --status "$new_status" >>"$LOG_FILE" 2>&1; then
    log "ERROR: factory-project set-status failed for issue #$issue_num → $new_status"
    return 1
  fi
  # Remove only the status:* labels the issue actually carries. gh resolves
  # every --remove-label name to a REPO label id first and fails the whole
  # removal on a name the repo doesn't have ("'status:testing' not found"),
  # so stripping all of ALL_STATUS_LABELS blindly would break every swap
  # whenever this list gets ahead of scripts/setup-factory-labels.sh, and a
  # stale status:* label misleads every reader of the labels (the cleanup sweep
  # reads the board column, ADR-0070). If the issue's labels can't be read,
  # fall back to the full list.
  local remove_args=() current_labels="" have_current=0 lbl
  if current_labels=$(gh issue view "$issue_num" --repo JakubAnderwald/drafto \
      --json labels --jq '.labels[].name' 2>>"$LOG_FILE"); then
    have_current=1
  fi
  IFS=',' read -ra _all_status <<< "$ALL_STATUS_LABELS"
  for lbl in "${_all_status[@]}"; do
    [[ "$lbl" == "$new_label" ]] && continue
    if [[ "$have_current" -eq 1 ]] && ! grep -qxF -- "$lbl" <<<"$current_labels"; then
      continue
    fi
    remove_args+=(--remove-label "$lbl")
  done
  # ${arr[@]+...}: an empty array under `set -u` is an unbound-variable error
  # in bash 3.2 (/bin/bash on macOS, which launchd runs).
  if ! gh issue edit "$issue_num" --repo JakubAnderwald/drafto \
      --add-label "$new_label" ${remove_args[@]+"${remove_args[@]}"} >>"$LOG_FILE" 2>&1; then
    log "WARNING: gh issue edit failed for issue #$issue_num (label swap → $new_label); board state still advanced"
  fi
  # Record the transition for the runbook's `factory:status` view.
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
    "$issue_num" lastStatus "$new_status" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# Spec validation — the bash structural gate before invoking Claude. The
# semantic check (does the "What" describe a coherent change?) is the
# planner's job; bash only enforces that the template's required sections
# are non-empty.
#
# Returns "" on pass, or a short reason string on fail. We deliberately
# accept the parsed spec from factory-bundle.mjs (single source of truth)
# rather than re-parsing in bash.
spec_missing_section() {
  local spec_json="$1"
  if [[ -z "$(echo "$spec_json" | jq -r '.what')" ]]; then
    echo "What"
    return 0
  fi
  if [[ -z "$(echo "$spec_json" | jq -r '.acceptance')" ]]; then
    echo "Acceptance criteria"
    return 0
  fi
  if [[ -z "$(echo "$spec_json" | jq -r '.outOfScope')" ]]; then
    echo "Out of scope"
    return 0
  fi
  # schemaChanges is required (yes|no); null means the dropdown wasn't set.
  if [[ "$(echo "$spec_json" | jq -r '.schemaChanges')" == "null" ]]; then
    echo "Schema changes?"
    return 0
  fi
  # Affected platforms requires at least one checkbox — UNLESS this is an
  # infra-only change (factory internals under scripts/, docs, CI) that touches
  # no app platform. infra-only is signalled by a ticked "None" box
  # (spec.infraOnly) OR the parity:infra-only label (both surface as
  # parityOverride="infra-only"). None / infra-only is mutually exclusive with
  # the platform boxes AND with a single-platform parity:<x>-only label.
  local parity_override="${2:-}"
  local platforms_count infra_box
  platforms_count=$(echo "$spec_json" | jq '.affectedPlatforms | length')
  infra_box=$(echo "$spec_json" | jq -r '.infraOnly')
  if [[ "$infra_box" == "true" || "$parity_override" == "infra-only" ]]; then
    # None / infra-only with a ticked platform box is contradictory.
    if [[ "$platforms_count" != "0" ]]; then
      echo "Affected platforms (None / infra-only can't be combined with a platform box)"
      return 0
    fi
  fi
  if [[ "$infra_box" == "true" && -n "$parity_override" && "$parity_override" != "infra-only" ]]; then
    # A ticked None box plus a single-platform parity:<x>-only label conflicts.
    echo "Affected platforms (None box conflicts with the $parity_override label)"
    return 0
  fi
  if [[ "$infra_box" != "true" && "$parity_override" != "infra-only" && "$platforms_count" == "0" ]]; then
    echo "Affected platforms"
    return 0
  fi
  echo ""
}

# Build the per-issue context bundle by piping a JSON envelope into
# factory-bundle.mjs (mirrors how support-agent.sh uses build-bundle.mjs).
#
# When $3 is a non-empty JSON object, it's forwarded as the `replan` field —
# factory-bundle.mjs envelopes the prior plan body and drops it through to
# the planner so it can edit-in-place instead of posting a new comment.
build_plan_bundle() {
  local issue_entry="$1"
  local comments_json="$2"
  local replan_json="${3:-null}"
  local probe_json="${4:-null}"
  local repo_head_ref
  repo_head_ref=$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  jq -n \
    --argjson issue "$issue_entry" \
    --argjson comments "$comments_json" \
    --argjson replan "$replan_json" \
    --argjson probe "$probe_json" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg repoNwo "JakubAnderwald/drafto" \
    --arg headRef "$repo_head_ref" \
    '{
       kind: "factory_plan",
       issue: $issue,
       comments: $comments,
       config: {
         phase: $phase,
         allowlist: ($allowlist | split(",") | map(ascii_downcase | sub("^\\s+";"") | sub("\\s+$";""))),
         oauthUserEmail: $oauthUserEmail
       },
       repo: { nameWithOwner: $repoNwo, headRef: $headRef }
     }
     + (if $replan == null then {} else { replan: $replan } end)
     + (if $probe == null then {} else { probe: $probe } end)' \
    | node "$SCRIPT_DIR/lib/factory-bundle.mjs"
}

# Fetch the issue body + labels + comments via gh. The board-item shape we get
# from factory-project.mjs has number/title/url/labels but not the body, so
# we pull the full record once per item.
fetch_issue_record() {
  local issue_num="$1"
  gh issue view "$issue_num" --repo JakubAnderwald/drafto \
    --json number,title,body,state,labels,createdAt 2>>"$LOG_FILE" \
    | jq '{
        number: .number,
        title: .title,
        body: (.body // ""),
        state: .state,
        labels: (.labels | map(.name)),
        createdAt: .createdAt
      }'
}

# Fetch issue comments via the API (gh issue view truncates to 100).
# `authorAssociation` is required by the comment detectors: only OWNER comments
# newer than the plan or the feedback mark count as a replan or revision
# trigger. OWNER alone doesn't prove the operator wrote it: support-agent step
# 4.5 forwards a customer's email reply under the Mac mini's gh identity, so a
# forward is OWNER too. The detectors therefore also run every comment through
# the support-forward gate (gate_support_forwards). This returns every comment,
# forwards included: the planner and implementer bundles, and the marker and
# idempotency checks, read the same list.
fetch_issue_comments() {
  local issue_num="$1"
  gh api --paginate "repos/JakubAnderwald/drafto/issues/$issue_num/comments" 2>>"$LOG_FILE" \
    | jq '[ .[] | {
        id: .id,
        user: { login: .user.login },
        body: (.body // ""),
        createdAt: .created_at,
        authorAssociation: (.author_association // "NONE")
      } ]'
}

# plan_comment_jq — a jq `def is_plan:` for the one test of "this comment is
# the factory's plan", used by every plan finder below and by plan_reply_check.
# A plan is posted under the Mac mini's gh identity (OWNER) with the marker
# (FACTORY_PLAN_MARKER in factory-bundle.mjs) as its first line; leading
# whitespace is tolerated. On a public repo anyone can post a comment that
# carries the marker, and the replan sweep and --implement act on the plan
# these helpers find, so a comment from anyone else, or one with the marker
# further down, is never a plan. A function, not a variable, so the tests that
# extract a finder can extract this with it.
plan_comment_jq() {
  printf '%s' 'def is_plan: .authorAssociation == "OWNER" and ((.body // "") | test("\\A\\s*<!-- drafto-factory-plan -->"));'
}

# Has the issue already been planned (a factory plan comment present)? Used for
# idempotency — if a prior tick already posted the plan but the status
# transition failed, we don't re-invoke Claude.
issue_already_planned() {
  local comments_json="$1"
  if echo "$comments_json" | jq -e "$(plan_comment_jq) any(.[]; is_plan)" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

# Extract the (most recent) factory plan comment as a JSON object with id,
# url-suffix, body, and createdAt. Prints "null" if no plan comment exists.
# Newest-first match — if the operator manually re-posted a plan, we edit the
# most recent one.
extract_plan_comment() {
  local comments_json="$1"
  echo "$comments_json" | jq -c "$(plan_comment_jq)"'
    map(select(is_plan))
    | sort_by(.createdAt)
    | .[-1] // null
  '
}

# Pull out the comment IDs that the planner has already acknowledged via
# `<!-- drafto-factory-replan-ack:<id> -->` markers inside the plan body. The
# detector skips any OWNER comment whose ID is in this set, so a successful
# replan doesn't re-trigger on the same comment next tick.
extract_acked_comment_ids() {
  local plan_body="$1"
  # Use python via node to avoid bash regex traps with large IDs / weird
  # whitespace. The IDs are numeric GitHub comment ids (int64), which jq
  # would round when crossing 2^53 — we want them as strings.
  echo "$plan_body" | node -e '
    let buf = "";
    process.stdin.on("data", (d) => { buf += d; });
    process.stdin.on("end", () => {
      const re = /<!--\s*drafto-factory-replan-ack:([^\s>]+)\s*-->/g;
      const ids = [];
      let m;
      while ((m = re.exec(buf)) !== null) ids.push(m[1]);
      process.stdout.write(JSON.stringify(ids));
    });
  '
}

# ── Support-forward gate (ADR-0066) ─────────────────────────────────────────
# support-agent step 4.5 forwards a customer's email reply onto the linked
# issue, posted under the Mac mini's gh identity, so it arrives as an OWNER
# comment just like the operator's own. Anyone can reply to a support thread,
# so OWNER can't tell "the operator asked for a change" from "a stranger
# emailed". Without this gate, that stranger could replan a card, or roll an In
# Test card back and have their text fed to the implementer. Both comment
# detectors (unacked_owner_comments, owner_comments_since) run their result
# through gate_support_forwards, so every replan and revision trigger keeps a
# forward out unless it provably comes from an allowlisted reporter.

# support_forward_filter <comments-json> <allowlist-csv> <reporter-email>
# Pure, one jq pass, no I/O. Prints {"kept":[<comment>…],"dropped":[{"id",
# "reason"}…]}. A comment is a FORWARD when its body mentions
# `drafto-support-forward` or `Customer replied via support@` anywhere (any
# case). A forward is kept only when all of these hold:
#   - exactly one UNQUOTED line (one not starting with `>`) mentions
#     drafto-support-forward, and that line is the whole marker,
#     `<!-- drafto-support-forward sender:<addr> -->`, where <addr> has an `@`
#     and no whitespace or `<>`;
#   - <addr>, lower-cased, is in the allowlist;
#   - <reporter-email>, the reporter the support state recorded for the issue,
#     is empty or allowlisted too.
# Any other forward is dropped, with the reason. Step 4.5 `> `-quotes every
# line of the customer's text, so a marker the customer typed sits on a quoted
# line and counts for nothing, or it makes a second marker. Either way the
# forward is dropped. A forward with no marker is dropped too: one posted
# before the marker existed, or one the agent got wrong. Deny by default. A
# comment that isn't a forward passes through untouched. A lone `\r` doesn't
# split a line, so text after one stays on its quoted line.
support_forward_filter() {
  local comments_json="$1" allowlist="$2" reporter="$3"
  echo "$comments_json" | jq -c --arg allow "$allowlist" --arg reporter "$reporter" '
    def norm: ascii_downcase | gsub("^\\s+|\\s+$"; "");
    def in_list($list): . as $e | any($list[]; . == $e);
    ($allow | split(",") | map(norm) | map(select(length > 0))) as $allowed
    | ($reporter | norm) as $rep
    | map(
        (.body // "") as $b
        | if ($b | test("drafto-support-forward|customer replied via support@"; "i")) | not then
            {c: ., reason: null}
          else
            [ $b | split("\n")[] | rtrimstr("\r")
              | select(test("^\\s*>") | not)
              | select(test("drafto-support-forward"; "i")) ] as $marks
            | ([ ($marks[0] // "") | gsub("^\\s+|\\s+$"; "")
                 | capture("^<!--\\s*drafto-support-forward\\s+sender:\\s*(?<addr>[^\\s<>]+@[^\\s<>]+)\\s*-->$")
                 | .addr | norm ] | .[0]) as $sender
            | {c: ., reason: (
                if ($marks | length) == 0 then
                  (if ($b | test("drafto-support-forward"; "i")) then "marker-only-in-quoted-text" else "no-marker" end)
                elif ($marks | length) > 1 then "multiple-markers"
                elif $sender == null then "malformed-marker"
                elif ($sender | in_list($allowed)) | not then "sender-not-allowlisted"
                elif $rep != "" and (($rep | in_list($allowed)) | not) then "reporter-not-allowlisted"
                else null end)}
          end
      )
    | {kept: map(select(.reason == null) | .c),
       dropped: map(select(.reason != null) | {id: (.c.id | tostring), reason})}
  '
}

# gate_support_forwards <comments-json> [<issue>]
# The gate both comment detectors apply. Prints <comments-json> minus the
# forwards support_forward_filter drops, and logs one line per dropped comment:
# its id and the reason, never its body or the sender. The failure notice posts
# the log's tail to a public issue. Each line, and each warning below, is
# written once per daily log file, not once per call. Given an <issue>, and
# only when a comment looks like a forward, it first reads the reporter email
# the support state recorded for that issue. A forward on an issue a non-allowlisted customer
# filed is then never actionable, whatever its marker says. With no <issue>, or
# a state file it can't read (logged), only the marker is checked, and that
# still denies a forward by default. Operator comments cost nothing extra: the
# state is read only when a forward's needle appears. Stdout is the caller's
# captured value, so this logs with logerr, never log. Prints nothing and
# returns 1 if the filter itself fails, like the detectors' own jq.
gate_support_forwards() {
  local comments_json="$1" issue="${2:-}" reporter="" state_file="${SUPPORT_STATE_FILE:-}" result warn=""
  if [[ -n "$issue" ]] && grep -qiE 'drafto-support-forward|customer replied via support@' <<<"$comments_json"; then
    if [[ -z "$state_file" || ! -r "$state_file" ]]; then
      warn="WARNING: support-forward gate: support state ${state_file:-<unset>} is unreadable; checking #$issue's forwards on their marker alone"
    elif ! reporter=$(node "$SCRIPT_DIR/lib/state-cli.mjs" get-reporter-email "$issue" \
        --state-file "$state_file" 2>>"$LOG_FILE"); then
      warn="WARNING: support-forward gate: get-reporter-email failed for #$issue; checking its forwards on their marker alone"
      reporter=""
    fi
  fi
  # Once per daily log file, like the dropped-comment lines below: a forward
  # that stays in the comments trips the same warning on every tick.
  if [[ -n "$warn" ]]; then
    grep -qF -- "$warn" "${LOG_FILE:-}" 2>/dev/null || logerr "$warn"
  fi
  if ! result=$(support_forward_filter "$comments_json" "${SUPPORT_ALLOWLIST:-}" "$reporter") \
      || [[ -z "$result" ]]; then
    logerr "ERROR: support-forward gate: filter failed for #${issue:-?}"
    return 1
  fi
  # Once per daily log file, as support-agent.sh does for its unrouted issues.
  # The detectors run every 5-minute tick, and twice per tick for an In Test
  # card (has_actionable_feedback, then the sweep). A forward that stays
  # dropped would otherwise repeat until it filled the 20-line tail the
  # failure notice posts. A newly dropped comment, or a new reason for an old
  # one, still logs. `#<issue>:`, `comment <id> ` and `(<reason>)` delimit
  # every field, so one line can't match another.
  local id reason msg
  while read -r id reason; do
    [[ -n "$id" ]] || continue
    msg="Issue #${issue:-?}: support-forwarded comment $id is not replan or revision feedback ($reason)"
    grep -qF -- "$msg" "${LOG_FILE:-}" 2>/dev/null || logerr "$msg"
  done < <(echo "$result" | jq -r '.dropped[] | "\(.id) \(.reason)"')
  echo "$result" | jq -c '.kept'
}

# Compute the list of OWNER-association comment IDs that are NEWER than the
# plan comment AND not present in the acked-ids set. The result is a JSON
# array of stringified comment IDs (kept as strings to dodge int64 rounding).
# Bots and non-owner commenters are ignored. OWNER isn't enough on its own: a
# customer reply forwarded by support-agent step 4.5 is posted under the Mac
# mini's gh identity, so it's OWNER too. Every survivor therefore goes through
# the support-forward gate. An allowlisted reporter's email reply still
# replans, through its provenance marker. A stranger's never does (ADR-0066).
# Pass <issue> so the gate can also check the issue's recorded reporter. With
# no <issue>, only the marker is checked. The factory posts under that same
# identity, so its own marker comments are skipped too
# (as owner_comments_since does): the reply the planner posts to each trigger
# comment must not read as fresh feedback and start another replan.
unacked_owner_comments() {
  local comments_json="$1"
  local plan_created_at="$2"
  local acked_json="$3"
  local issue="${4:-}" owner kept
  owner=$(echo "$comments_json" | jq -c \
    --arg planAt "$plan_created_at" \
    --argjson acked "$acked_json" \
    '
      map(select(
        (.authorAssociation == "OWNER")
        and ((.createdAt) > $planAt)
        and (((.body // "") | test("<!-- drafto-factory")) | not)
        and (((.id | tostring)) as $id | ($acked | index($id)) | not)
      ))
    ') || return 1
  kept=$(gate_support_forwards "$owner" "$issue") || return 1
  echo "$kept" | jq -c 'map(.id | tostring)'
}

# ── Replies to operator comments (Plan Review + In Test) ───────────────────
# Every operator comment gets its own reply on the issue. The model (planner or
# implementer) writes each one to <reply-dir>/<commentId>.md and never posts it:
# bash posts it with the comment's marker appended (lib/issue-reply.mjs). So a
# reply never depends on the model remembering the marker — a reply without one
# would read back as fresh OWNER feedback and start another replan or revision —
# and bash posts a fixed fallback for any comment left without a reply.

# reply_dir_for <issue> — where the model writes its replies for this issue:
# under the factory's own logs/ (mode 700, gitignored), not a guessable /tmp
# path another account on this Mac could write into first. Whatever is in it is
# posted on the public issue.
reply_dir_for() { printf '%s/logs/factory/replies/issue-%s' "$REPO_ROOT" "$1"; }

# reset_reply_dir <issue> — empty the reply directory before a run, so a reply
# left from an earlier run can't be posted as this run's.
reset_reply_dir() {
  local dir
  dir=$(reply_dir_for "$1")
  rm -rf "$dir" && mkdir -p "$(dirname "$dir")" && mkdir -m 700 "$dir"
}

# reply_markers_for <comments-json> <marker-prefix> — {commentId, marker} for
# each comment that needs an answer: approval noise ("thanks", "lgtm") needs
# none. One jq pass for the ids and bodies (base64, so tabs and newlines in a
# body survive), and the result is always valid JSON ("[]" at worst).
reply_markers_for() {
  local comments="$1" prefix="$2" ids="" id body64 out
  while IFS=$'\t' read -r id body64; do
    [[ "$id" =~ ^[0-9]+$ ]] || continue
    if is_noise_comment "$(printf '%s' "$body64" | base64 --decode 2>/dev/null)"; then
      continue
    fi
    ids+="$id "
  done < <(echo "$comments" | jq -r '.[] | [(.id | tostring), ((.body // "") | @base64)] | @tsv' 2>/dev/null)
  out=$(jq -cn --arg ids "$ids" --arg p "$prefix" \
    '$ids | split(" ") | map(select(test("^[0-9]+$")) | {commentId: ., marker: ($p + .)})' 2>/dev/null) || out=""
  printf '%s' "${out:-[]}"
}

# fetch_comments_retry <issue> — the issue's comments, as fetch_issue_comments
# prints them, retried twice on failure. Prints nothing and returns 1 when they
# still can't be read.
fetch_comments_retry() {
  local issue_num="$1" comments attempt
  for attempt in 1 2 3; do
    if comments=$(fetch_issue_comments "$issue_num" 2>/dev/null) && [[ -n "$comments" ]]; then
      printf '%s' "$comments"
      return 0
    fi
    if [[ "$attempt" -lt 3 ]]; then sleep 2; fi
  done
  return 1
}

# comments_have_marker <comments-json> <marker> — exit 0 when a comment from the
# factory's identity (OWNER) carries <marker>. The repo is public, so another
# user's comment quoting a marker must not count as a reply. The ([^0-9]|$)
# suffix stops reply-123 from matching reply-1234.
comments_have_marker() {
  echo "$1" | jq -e --arg m "${2}([^0-9]|\$)" \
    'any(.[]; .authorAssociation == "OWNER" and ((.body // "") | test($m)))' >/dev/null 2>&1
}

# post_issue_replies <issue> <comments-json|""> <markers-json>
# Post each reply the model wrote — <reply-dir>/<commentId>.md for each
# {commentId, marker} in <markers-json> — as its own comment, defanged and with
# the marker appended. A reply whose marker is already on the issue (an earlier
# attempt) isn't posted again; with no comments to check against, it is posted.
# A posted file is deleted, so a second call can't post it twice while GitHub's
# listing lags. Appends each id posted to POSTED_REPLY_IDS (space-padded; the
# caller starts it as " " for the run).
post_issue_replies() {
  local issue_num="$1" comments="$2" markers="${3:-[]}" dir n i id marker file body
  dir=$(reply_dir_for "$issue_num")
  n=$(echo "$markers" | jq 'length' 2>/dev/null || echo "0")
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  for ((i=0; i<n; i++)); do
    id=$(echo "$markers" | jq -r ".[${i}].commentId // \"\"" 2>/dev/null || echo "")
    marker=$(echo "$markers" | jq -r ".[${i}].marker // \"\"" 2>/dev/null || echo "")
    [[ "$id" =~ ^[0-9]+$ && -n "$marker" ]] || continue
    file="$dir/$id.md"
    [[ -s "$file" ]] || continue
    if [[ -n "$comments" ]] && comments_have_marker "$comments" "$marker"; then
      log "Issue #$issue_num: the reply to comment $id is already posted; not posting it again"
      continue
    fi
    if ! body=$(node "$SCRIPT_DIR/lib/issue-reply.mjs" compose --file "$file" --marker "$marker" 2>>"$LOG_FILE"); then
      log "WARNING: the reply to comment $id on #$issue_num is empty or unreadable; not posting it"
      continue
    fi
    if printf '%s' "$body" | gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file - >>"$LOG_FILE" 2>&1; then
      log "Issue #$issue_num: posted the reply to comment $id ($marker)"
      POSTED_REPLY_IDS+="$id "
      rm -f "$file"
    else
      log "WARNING: posting the reply to comment $id on #$issue_num failed"
    fi
  done
}

# plan_reply_check <issue> <reply-markers-json> [final]
# After a replan run, every trigger comment that needs an answer (one
# {commentId, marker} entry, built by reply_markers_for) gets its own reply:
# editing the plan alone notifies nobody and buries the answer, which is how
# #718's question went unanswered. The planner's reply for a comment is posted
# only once the plan acks that comment (in any plan comment: the planner may
# post a fresh one, action=planned): before that, the edit it describes hasn't
# landed, and the next tick's replan writes a fresh reply. A handled comment
# with no reply gets a fixed fallback.
# With [final] 1 the card is leaving Plan Review (Blocked) and no replan will
# come, so an unacked comment is answered too: with the planner's reply if it
# wrote one, otherwise a fallback, under drafto-factory-plan-blocked-reply-<id>
# — a different marker, so that if the card comes back the next replan of the
# same comment still gets its own reply. Fails CLOSED when the comments can't
# be read: without them the acks are unknown.
plan_reply_check() {
  local issue_num="$1" markers="${2:-[]}" final="${3:-0}"
  local comments acked plan_id plan_link url n i id marker blocked to_post="[]"
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  n=$(echo "$markers" | jq 'length' 2>/dev/null || echo "0")
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  [[ "$n" -gt 0 ]] || return 0
  if ! comments=$(fetch_comments_retry "$issue_num"); then
    log "WARNING: could not read #$issue_num's comments to check the plan replies; skipping"
    return 0
  fi
  # Plan comments are the factory's own (OWNER): on a public repo anyone can
  # post one that looks like a plan and acks a comment.
  acked=$(extract_acked_comment_ids "$(echo "$comments" | jq -r \
    "$(plan_comment_jq)"' [.[] | select(is_plan) | .body] | join("\n")')")
  [[ -n "$acked" ]] || acked='[]'
  # Which reply each comment is due: its own marker once acked, the Blocked one
  # when final; none yet otherwise.
  for ((i=0; i<n; i++)); do
    id=$(echo "$markers" | jq -r ".[${i}].commentId // \"\"")
    marker=$(echo "$markers" | jq -r ".[${i}].marker // \"\"")
    [[ "$id" =~ ^[0-9]+$ && -n "$marker" ]] || continue
    if echo "$acked" | jq -e --arg id "$id" 'index($id) != null' >/dev/null 2>&1; then
      to_post=$(echo "$to_post" | jq -c --arg id "$id" --arg m "$marker" '. + [{commentId: $id, marker: $m, final: false}]')
    elif [[ "$final" -eq 1 ]]; then
      to_post=$(echo "$to_post" | jq -c --arg id "$id" --arg m "drafto-factory-plan-blocked-reply-$id" \
        '. + [{commentId: $id, marker: $m, final: true}]')
    fi
  done
  post_issue_replies "$issue_num" "$comments" "$to_post"
  # The same comment extract_plan_comment picks: the newest by createdAt.
  plan_id=$(echo "$comments" | jq -r \
    "$(plan_comment_jq)"' [.[] | select(is_plan)] | sort_by(.createdAt) | last | .id // "" | tostring')
  url="https://github.com/JakubAnderwald/drafto/issues/$issue_num"
  plan_link="the plan"
  [[ "$plan_id" =~ ^[0-9]+$ ]] && plan_link="[the plan]($url#issuecomment-$plan_id)"
  n=$(echo "$to_post" | jq 'length')
  for ((i=0; i<n; i++)); do
    id=$(echo "$to_post" | jq -r ".[${i}].commentId")
    marker=$(echo "$to_post" | jq -r ".[${i}].marker")
    blocked=$(echo "$to_post" | jq -r ".[${i}].final")
    # Posted just now: GitHub may not list it yet.
    if [[ "$POSTED_REPLY_IDS" == *" $id "* ]] || comments_have_marker "$comments" "$marker"; then
      continue
    fi
    log "Issue #$issue_num: no plan reply found for $marker; posting the fallback"
    # Recorded like a posted reply, so the Blocked path's second call can't
    # post it again while GitHub's listing lags.
    if [[ "$blocked" == "true" ]]; then
      if gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
        --body "🏭 **The factory couldn't revise the plan for [your comment]($url#issuecomment-$id), and no reply to it was posted.**

The card is in **Blocked**, and $plan_link is as it was. The factory log on the Mac mini has the details; once the card is back in **Plan Review**, the factory looks at your comment again.

<!-- $marker -->" >>"$LOG_FILE" 2>&1; then
        POSTED_REPLY_IDS+="$id "
      fi
    else
      if gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
        --body "🏭 **No reply was posted to [your comment]($url#issuecomment-$id).**

The factory handled it in $plan_link, which is current. If the plan doesn't answer your comment, comment again.

<!-- $marker -->" >>"$LOG_FILE" 2>&1; then
        POSTED_REPLY_IDS+="$id "
      fi
    fi
  done
}

# ── Plan size estimate + factory-oversize label (ADR-0083) ─────────────────
# Every plan ends with <!-- drafto-factory-plan-size:<class>:<estLines> -->, the
# planner's estimate of the lines the PR adds. An oversize plan gets the
# factory-oversize label (plan_size_label). Its "Proposed split" is advice for
# the operator, who files any sub-issues by hand: the factory never does.

OVERSIZE_LABEL_READY=""  # per-tick cache: "" unknown, 1 ready, 0 not ready

# oversize_label_ready — does the repo have the factory-oversize label? gh
# --add-label refuses a label the repo lacks, so the add checks first, as
# verify_column_ready checks status:testing. Checked once per tick and cached,
# logged when missing. Never call this from a command substitution: the cache
# would die with the subshell.
oversize_label_ready() {
  if [[ -z "$OVERSIZE_LABEL_READY" ]]; then
    OVERSIZE_LABEL_READY=0
    if gh api "repos/JakubAnderwald/drafto/labels/$OVERSIZE_LABEL" --silent \
        >/dev/null 2>>"$LOG_FILE"; then
      OVERSIZE_LABEL_READY=1
    else
      # Once per daily log file: the replan sweep asks on every tick.
      local msg="WARNING: the repo has no $OVERSIZE_LABEL label (or the lookup failed); oversize plans go unlabelled (run scripts/setup-factory-labels.sh)"
      grep -qF -- "$msg" "${LOG_FILE:-}" 2>/dev/null || log "$msg"
    fi
  fi
  [[ "$OVERSIZE_LABEL_READY" == "1" ]]
}

PLAN_SIZE_LAST=""  # "<issue>:<0|1>": factory-oversize as plan_size_label last set it this tick

# plan_size_label <issue> <labels-csv> [<plan-body>] — keep the
# factory-oversize label in step with the size marker in the OWNER plan: at or
# over FACTORY_PLAN_OVERSIZE_LINES the label goes on, below it it comes off.
# Its own gh issue edit, never part of transition_status's status-label swap.
# <labels-csv> is the board item's label list, which the sweeps already hold
# (only this function changes factory-oversize, and PLAN_SIZE_LAST carries an
# edit it made earlier in the same tick). Without <plan-body> the plan is read
# from the issue, as after a plan run; the replan sweep passes the body it
# already read, on every tick, so an edit that failed, or a label created
# since, is caught up without waiting for another replan. A plan with no
# marker (one written before ADR-0083, or a planner that left it out) leaves
# the label as it is. Never fails the tick.
plan_size_label() {
  local issue_num="$1" labels_csv="${2:-}" plan_body comments size est cls has=0 msg
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  [[ "$FACTORY_PLAN_OVERSIZE_LINES" -gt 0 ]] || return 0
  if [[ $# -ge 3 ]]; then
    plan_body="$3"
  elif ! comments=$(fetch_comments_retry "$issue_num"); then
    log "WARNING: could not read #$issue_num's comments for the plan's size; leaving its labels as they are"
    return 0
  else
    plan_body=$(extract_plan_comment "$comments" | jq -r '.body // ""' 2>/dev/null || echo "")
  fi
  size=$(printf '%s' "$plan_body" | node "$SCRIPT_DIR/lib/plan-size.mjs" 2>>"$LOG_FILE" || echo "null")
  est=$(echo "$size" | jq -r '.estLines // empty' 2>/dev/null || echo "")
  cls=$(echo "$size" | jq -r '.sizeClass // empty' 2>/dev/null || echo "")
  if ! [[ "$est" =~ ^[0-9]+$ ]]; then
    # Once per daily log file: the replan sweep looks on every tick.
    msg="Issue #$issue_num: the plan has no size marker; leaving the $OVERSIZE_LABEL label as it is"
    grep -qF -- "$msg" "${LOG_FILE:-}" 2>/dev/null || log "$msg"
    return 0
  fi
  if [[ "$PLAN_SIZE_LAST" == "$issue_num:"* ]]; then
    has="${PLAN_SIZE_LAST#*:}"
  elif [[ ",$labels_csv," == *",$OVERSIZE_LABEL,"* ]]; then
    has=1
  fi
  if [[ "$est" -ge "$FACTORY_PLAN_OVERSIZE_LINES" ]]; then
    [[ "$has" -eq 0 ]] || return 0
    oversize_label_ready || return 0
    if gh issue edit "$issue_num" --repo JakubAnderwald/drafto \
        --add-label "$OVERSIZE_LABEL" >>"$LOG_FILE" 2>&1; then
      PLAN_SIZE_LAST="$issue_num:1"
      log "Issue #$issue_num: the plan estimates ~$est added lines ($cls), at least $FACTORY_PLAN_OVERSIZE_LINES → added $OVERSIZE_LABEL"
    else
      log "WARNING: adding $OVERSIZE_LABEL to #$issue_num failed; the next tick tries again"
    fi
  else
    [[ "$has" -eq 1 ]] || return 0
    if gh issue edit "$issue_num" --repo JakubAnderwald/drafto \
        --remove-label "$OVERSIZE_LABEL" >>"$LOG_FILE" 2>&1; then
      PLAN_SIZE_LAST="$issue_num:0"
      log "Issue #$issue_num: the plan now estimates ~$est added lines ($cls), under $FACTORY_PLAN_OVERSIZE_LINES → removed $OVERSIZE_LABEL"
    else
      log "WARNING: removing $OVERSIZE_LABEL from #$issue_num failed; the next tick tries again"
    fi
  fi
}

# ── /split (ADR-0104) ───────────────────────────────────────────────────────
# The operator comments `/split` on a Plan Review card; the replan sweep hands
# the card to split_card instead of replanning it. The splitter (a Claude run
# with no tools, scripts/factory-split-prompt.md) only prints text. Bash does
# every write: it checks each body (factory-split.mjs parse, then
# spec_missing_section), files the sub-cards, links them as sub-issues, moves
# the first to Ready, and parks the parent in Backlog with the factory-split
# label. One factory comment answers the /split, with an ack marker per
# directive, so a directive never runs twice and never reads as replan
# feedback. A run that can't be finished (gh down, a tick killed part-way)
# resumes on the next tick from what it recorded (splitChildren, the cards
# file), without a second Claude run.

# split_directive_jq — a jq `def is_split_directive:` for "this comment asks
# for a split": an OWNER comment whose whole body, trimmed, is `/split`.
# Anything more (a quote, a code fence, a second line) is not a directive, so
# it stays ordinary feedback.
split_directive_jq() {
  printf '%s' 'def is_split_directive: .authorAssociation == "OWNER" and (((.body // "") | gsub("^\\s+|\\s+$"; "")) == "/split");'
}

# split_acked_ids <comments-json> — the ids of the comments a factory (OWNER)
# comment has answered as /split directives, from their
# `<!-- drafto-factory-split-ack:<id> -->` markers: a JSON array of strings.
split_acked_ids() {
  echo "$1" | jq -c '[ .[] | select(.authorAssociation == "OWNER") | (.body // "")
    | scan("<!-- drafto-factory-split-ack:([0-9]+) -->") | .[0] ] | unique'
}

# split_trigger_ids <comments-json> <plan-created-at> [<issue>] [<plan-acked-json>]
# — the /split directives newer than the plan that nothing has answered yet: a
# JSON array of id strings, "[]" when there are none. A directive is answered
# by a factory comment's split ack, or by the plan itself (<plan-acked-json>,
# the plan's replan acks): a `/split` the planner already took as feedback
# (FACTORY_SPLIT=0 at the time, or a planner from before /split) never files
# sub-cards later. They pass the same OWNER and support-forward gate as replan
# feedback (owner_comments_since), so a forwarded email can't split a card.
split_trigger_ids() {
  local comments="$1" since="$2" issue="${3:-}" plan_acked="${4:-[]}" cands acked
  cands=$(owner_comments_since "$comments" "$since" "$issue") || return 1
  acked=$(split_acked_ids "$comments") || return 1
  echo "$plan_acked" | jq -e 'type == "array"' >/dev/null 2>&1 || plan_acked='[]'
  echo "$cands" | jq -c --argjson acked "$acked" --argjson planAcked "$plan_acked" "$(split_directive_jq)"'
    ($acked + [ $planAcked[] | tostring ]) as $answered
    | [ .[] | select(is_split_directive) | (.id | tostring)
      | select(. as $i | ($answered | index($i)) | not) ]'
}

# split_drop_directives <comments-json> <ids-json> [all] — <ids-json> (the
# replan sweep's unacked comment ids) without the /split directives in it:
# every directive with "all" (FACTORY_SPLIT=1: split_card handles them), only
# the ones a split already answered otherwise. Prints <ids-json> unchanged if
# the filter fails.
split_drop_directives() {
  local comments="$1" ids="$2" mode="${3:-acked}" acked out
  if acked=$(split_acked_ids "$comments") \
      && out=$(echo "$comments" | jq -c --argjson ids "$ids" --argjson acked "$acked" --arg mode "$mode" \
        "$(split_directive_jq)"'
        [ .[] | select(is_split_directive) | (.id | tostring)
          | select($mode == "all" or (. as $i | $acked | index($i))) ] as $drop
        | $ids | map(select(. as $i | ($drop | index($i)) | not))') \
      && [[ -n "$out" ]]; then
    echo "$out"
  else
    echo "$ids"
  fi
}

# split_dir_for <issue> — where split_card keeps the checked sub-cards between
# ticks: under the factory's own logs/ (gitignored), like the reply dirs.
split_dir_for() {
  printf '%s/logs/factory/split/issue-%s' "$REPO_ROOT" "$1"
}

# split_children_record <issue> — the issue's splitChildren record
# ("<plan comment id>:<total>:<n1>,<n2>…"), or "" when there is none.
split_children_record() {
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$1" --state-file "$STATE_FILE" 2>>"$LOG_FILE" \
    | jq -r '.splitChildren // ""' 2>/dev/null || echo ""
}

# split_plan_hash <plan-body> — the sha256 of the plan body, "" if shasum fails.
# A replan edits the plan comment in place and keeps its id, so the saved
# sub-cards carry this hash too (plan-<id>.sha256) to tell which plan they
# were split from.
split_plan_hash() {
  printf '%s' "$1" | shasum -a 256 2>/dev/null | cut -c1-64 || true
}

# split_ack_lines <trigger-ids-json> — one ack marker line per directive.
split_ack_lines() {
  echo "${1:-[]}" | jq -r '.[] | select(test("^[0-9]+$")) | "<!-- drafto-factory-split-ack:\(.) -->"' 2>/dev/null || true
}

# split_abort <issue> <trigger-ids-json> <reason> [<retry-advice>] — nothing
# gets filed: tell the operator why, and ack the directives so the splitter
# doesn't run again every tick. A new `/split` comment tries again.
# <retry-advice> replaces the default "fix the plan first" advice, for a
# failure that says nothing about the plan (a failed run).
split_abort() {
  local issue_num="$1" triggers="${2:-[]}" reason="${3%.}" advice="${4:-}"
  [[ -n "$advice" ]] || advice="To try again, comment what the plan should change (the planner revises it), then comment \`/split\` again."
  log "Issue #$issue_num: /split not filed: $reason"
  if printf '%s' "🏭 **Split not filed.** ${reason}.

Nothing was created, and the card stays in **Plan Review**. ${advice} Or file the sub-cards by hand from the plan's **Proposed split**.

$(split_ack_lines "$triggers")" | gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file - >>"$LOG_FILE" 2>&1; then
    return 0
  fi
  log "WARNING: posting the /split notice on #$issue_num failed; the next tick tries the split again"
}

# split_write_cards <issue> <issue-record-json> <plan-body> <trigger-ids-json> <cards-file>
# Run the splitter and keep its sub-cards in <cards-file> once every one passes
# factory-split.mjs parse and the spec gate. Returns 1 when there is nothing to
# file: split_abort has told the operator why, or (bundle or file trouble) the
# next tick tries again. A session limit pauses the factory and ends the tick,
# as the plan runs do.
split_write_cards() {
  local issue_num="$1" record="$2" plan_body="$3" triggers="${4:-[]}" cards_file="$5"
  local bundle rc=0 input out_file start_iso parsed n i spec missing
  bundle=$(jq -n --argjson issue "$record" --arg planBody "$plan_body" '{issue: $issue, planBody: $planBody}' \
    | node "$SCRIPT_DIR/lib/factory-split.mjs" bundle 2>>"$LOG_FILE") || rc=$?
  if [[ $rc -eq 3 ]]; then
    split_abort "$issue_num" "$triggers" "The plan has no **Proposed split** section, so there is nothing to file"
    return 1
  elif [[ $rc -ne 0 || -z "$bundle" ]]; then
    log "WARNING: building the /split bundle for #$issue_num failed; the next tick tries again"
    return 1
  fi
  input=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
    "$(cat "$SCRIPT_DIR/factory-split-prompt.md")" "$bundle")
  out_file=$(mktemp -t factory-split-out.XXXXXX)
  start_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  log "Invoking claude for #$issue_num (split, effort=$FACTORY_PLAN_EFFORT, model=${FACTORY_MODEL:-opus[1m]}, cap ${CLAUDE_CALL_TIMEOUT_SEC:-360}s)"
  rc=0
  CLAUDE_CALL_TIMEOUT_SEC="${CLAUDE_CALL_TIMEOUT_SEC:-360}" \
    node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$input" --dangerously-skip-permissions --effort "$FACTORY_PLAN_EFFORT" --no-chrome --strict-mcp-config \
      --tools "" --model "${FACTORY_MODEL:-opus[1m]}" >"$out_file" 2>>"$LOG_FILE" || rc=$?
  if [[ $rc -ne 0 ]]; then
    cat "$out_file" >>"$LOG_FILE" 2>/dev/null || true
    rm -f "$out_file"
    if [[ $rc -ne 124 ]] && check_session_limit "$REPO_ROOT" "$start_iso"; then
      pause_for_session_limit
      log "=== factory-agent --${MODE_NAME:-plan} completed in $(( $(date +%s) - ${START_TIME:-$(date +%s)} ))s ==="
      exit 0
    fi
    split_abort "$issue_num" "$triggers" "The splitter run failed (exit $rc; the factory log on the Mac mini has the details)" \
      "This says nothing about the plan, so to try again just comment \`/split\` again."
    return 1
  fi
  cat "$out_file" >>"$LOG_FILE" 2>/dev/null || true
  parsed=$(node "$SCRIPT_DIR/lib/factory-split.mjs" parse --file "$out_file" 2>>"$LOG_FILE") || parsed=""
  rm -f "$out_file"
  if [[ "$(echo "$parsed" | jq -r '.ok' 2>/dev/null || echo "")" != "true" ]]; then
    split_abort "$issue_num" "$triggers" \
      "The splitter's sub-cards can't be filed: $(echo "$parsed" | jq -r '.reason // "its output is unreadable"' 2>/dev/null || echo "its output is unreadable")"
    return 1
  fi
  n=$(echo "$parsed" | jq '.cards | length')
  for ((i=0; i<n; i++)); do
    spec=$(echo "$parsed" | jq -c ".cards[${i}].spec")
    missing=$(spec_missing_section "$spec" "")
    if [[ -n "$missing" ]]; then
      split_abort "$issue_num" "$triggers" "The splitter's sub-card $((i+1)) fails the spec gate (missing: $missing)"
      return 1
    fi
  done
  if ! (umask 077 && echo "$parsed" | jq -c '[.cards[] | {title, body}]' >"$cards_file"); then
    log "WARNING: couldn't save #$issue_num's sub-cards to $cards_file; the next tick tries again"
    rm -f "$cards_file"
    return 1
  fi
  log "Issue #$issue_num: the splitter wrote $n sub-cards, and all of them pass the spec gate"
}

# split_file_children <issue> <plan-comment-id> <cards-file> — file each
# sub-card not filed yet, in order, and print all their numbers,
# space-separated. splitChildren ("<plan comment id>:<total>:<n1>,<n2>…")
# records each one as it is filed, so a tick that dies part-way resumes after
# the last one it recorded. Before filing card i it looks for an OWNER issue
# that already carries card i's hidden marker: a `gh issue create` whose reply
# was lost still filed the issue, and a retry must not file it twice. When that
# lookup fails it stops (returns 1) rather than risk a duplicate. Its stdout
# is the caller's list of numbers, so it logs with logerr, never log.
split_file_children() {
  local issue_num="$1" plan_id="$2" cards_file="$3" total rec done_csv="" i n dep composed title url recent body_file
  local nums=()
  total=$(jq 'length' "$cards_file" 2>/dev/null || echo "")
  if ! [[ "$total" =~ ^[0-9]+$ && "$total" -ge 1 ]]; then
    logerr "WARNING: #$issue_num's saved sub-cards ($cards_file) are unreadable; remove the file and comment /split again"
    return 1
  fi
  rec=$(split_children_record "$issue_num")
  if [[ "$rec" == "$plan_id:$total:"* ]]; then
    done_csv="${rec#"$plan_id:$total:"}"
    [[ "$done_csv" =~ ^[0-9]+(,[0-9]+)*$ ]] || done_csv=""
  fi
  if [[ -n "$done_csv" ]]; then
    IFS=',' read -ra nums <<<"$done_csv"
  fi
  body_file=$(mktemp -t factory-split-body.XXXXXX)
  for ((i=${#nums[@]}; i<total; i++)); do
    dep=""
    if [[ $i -gt 0 ]]; then dep="${nums[$((i-1))]}"; fi
    if ! composed=$(node "$SCRIPT_DIR/lib/factory-split.mjs" compose --cards-file "$cards_file" --index "$i" \
        --parent "$issue_num" --plan-comment "$plan_id" --total "$total" ${dep:+--depends-on "$dep"} 2>>"$LOG_FILE"); then
      logerr "WARNING: composing sub-card $((i+1))/$total of #$issue_num failed; the next tick tries again"
      rm -f "$body_file"
      return 1
    fi
    if ! recent=$(gh api "repos/JakubAnderwald/drafto/issues?state=all&sort=created&direction=desc&per_page=50" 2>>"$LOG_FILE") \
        || ! n=$(printf '%s' "$recent" | node "$SCRIPT_DIR/lib/factory-split.mjs" find-child --parent "$issue_num" \
          --plan-comment "$plan_id" --index "$i" 2>>"$LOG_FILE"); then
      logerr "WARNING: couldn't check whether sub-card $((i+1))/$total of #$issue_num is already filed; the next tick tries again"
      rm -f "$body_file"
      return 1
    fi
    if [[ -n "$n" ]]; then
      logerr "Issue #$issue_num: sub-card $((i+1))/$total is already filed as #$n"
    else
      title=$(echo "$composed" | jq -r '.title')
      echo "$composed" | jq -r '.body' >"$body_file"
      if ! url=$(gh issue create --repo JakubAnderwald/drafto --title "$title" --body-file "$body_file" 2>>"$LOG_FILE"); then
        logerr "WARNING: filing sub-card $((i+1))/$total of #$issue_num failed; the next tick tries again"
        rm -f "$body_file"
        return 1
      fi
      n=$(printf '%s' "${url##*/}" | tr -d '[:space:]')
      if ! [[ "$n" =~ ^[0-9]+$ ]]; then
        logerr "WARNING: gh issue create gave no issue number for sub-card $((i+1))/$total of #$issue_num; the next tick looks for it"
        rm -f "$body_file"
        return 1
      fi
      logerr "Issue #$issue_num: filed sub-card $((i+1))/$total as #$n"
    fi
    nums+=("$n")
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" splitChildren \
      "$plan_id:$total:$(IFS=,; echo "${nums[*]}")" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 \
      || logerr "WARNING: couldn't record #$n in #$issue_num's splitChildren; the marker check finds it next time"
  done
  rm -f "$body_file"
  echo "${nums[*]}"
}

# split_link_children <parent> <numbers> — link each sub-card as a GitHub
# sub-issue of the parent, skipping the ones already linked. Best effort: a
# link that fails is logged, and the sub-card's "Split from" line still names
# the parent.
split_link_children() {
  local parent="$1" nums="$2" linked n id
  if ! linked=$(gh api --paginate "repos/JakubAnderwald/drafto/issues/$parent/sub_issues" --jq '.[].number' 2>>"$LOG_FILE"); then
    log "WARNING: couldn't read #$parent's sub-issues; its sub-cards stay unlinked"
    return 0
  fi
  for n in $nums; do
    if grep -qx -- "$n" <<<"$linked"; then continue; fi
    if id=$(gh api "repos/JakubAnderwald/drafto/issues/$n" --jq '.id' 2>>"$LOG_FILE") \
        && [[ "$id" =~ ^[0-9]+$ ]] \
        && gh api -X POST "repos/JakubAnderwald/drafto/issues/$parent/sub_issues" -F "sub_issue_id=$id" >>"$LOG_FILE" 2>&1; then
      log "Issue #$parent: linked #$n as a sub-issue"
    else
      log "WARNING: linking #$n as a sub-issue of #$parent failed; its \"Split from\" line still names #$parent"
    fi
  done
}

# split_park_parent <item-id> <issue> — a split card goes to Backlog, which
# the factory ignores, without its status:* label (Backlog has none).
split_park_parent() {
  local item_id="$1" issue_num="$2" current lbl remove_args=()
  if ! node "$SCRIPT_DIR/lib/factory-project.mjs" set-status --item-id "$item_id" --status Backlog >>"$LOG_FILE" 2>&1; then
    log "WARNING: moving #$issue_num to Backlog failed; the next tick tries again"
    return 0
  fi
  if current=$(gh issue view "$issue_num" --repo JakubAnderwald/drafto --json labels --jq '.labels[].name' 2>>"$LOG_FILE"); then
    while IFS= read -r lbl; do
      if [[ "$lbl" == status:* ]]; then remove_args+=(--remove-label "$lbl"); fi
    done <<<"$current"
  fi
  if [[ ${#remove_args[@]} -gt 0 ]] && ! gh issue edit "$issue_num" --repo JakubAnderwald/drafto \
      ${remove_args[@]+"${remove_args[@]}"} >>"$LOG_FILE" 2>&1; then
    log "WARNING: removing #$issue_num's status label failed; the board says Backlog"
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
    "$issue_num" lastStatus "Backlog" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  log "Issue #$issue_num: split; moved to Backlog"
}

# split_finish <item-id> <issue> <plan-comment-id> <trigger-ids-json> <numbers>
# Put every sub-card on the board, move the first to Ready (unless it has
# already moved on), label the parent factory-split, post the split comment
# with the directives' acks, and park the parent in Backlog. Any step that
# fails returns before the comment, so the directive stays unanswered and the
# next tick repeats these steps; each one is safe to repeat. Once the comment
# is posted the split is done: splitChildren becomes "done:<plan comment id>:
# <n1>,<n2>…" and the saved cards go, so a later /split of the same plan
# comment (a replan keeps its id) starts afresh instead of reusing them.
split_finish() {
  local item_id="$1" issue_num="$2" plan_id="$3" triggers="${4:-[]}" nums="$5"
  local first="" first_status="Ready" first_line n info child_item child_status list="" count=0 dir
  local label="${SPLIT_LABEL:-factory-split}"
  for n in $nums; do
    count=$((count + 1))
    if ! info=$(node "$SCRIPT_DIR/lib/factory-project.mjs" ensure-item --issue "$n" 2>>"$LOG_FILE"); then
      log "WARNING: couldn't put #$n on the board; the next tick tries again"
      return 0
    fi
    child_status=$(echo "$info" | jq -r '.status // ""' 2>/dev/null || echo "")
    if [[ -z "$first" ]]; then
      first="$n"
      child_item=$(echo "$info" | jq -r '.itemId // ""')
      case "$child_status" in
        "" | Backlog)
          if ! transition_status "$child_item" "$n" "Ready"; then
            log "WARNING: moving #$n to Ready failed; the next tick tries again"
            return 0
          fi
          ;;
        *)
          log "Issue #$issue_num: sub-card #$n is already in $child_status; leaving it there"
          first_status="$child_status"
          ;;
      esac
      list+="- #$n (**$first_status**)"$'\n'
    else
      # Where the board says it is: one dragged on by hand before a resumed
      # split finishes isn't listed as waiting in Backlog.
      list+="- #$n (**${child_status:-Backlog}**)"$'\n'
    fi
  done
  if [[ "$first_status" == "Ready" ]]; then
    first_line="#$first is in **Ready**, so the factory plans it next."
  else
    first_line="#$first is already in **$first_status**."
  fi
  if ! gh issue edit "$issue_num" --repo JakubAnderwald/drafto --add-label "$label" >>"$LOG_FILE" 2>&1; then
    log "WARNING: adding $label to #$issue_num failed (if the repo lacks it, run scripts/setup-factory-labels.sh)"
  fi
  if ! printf '%s' "🏭 **Split into $count sub-cards.**

${list}
${first_line} Each later sub-card waits in **Backlog** with a \"Depends on\" line: drag it to **Ready** once the one before it has merged. Every sub-card still goes through Plan Review.

This card is now in **Backlog** with the \`$label\` label, and the factory leaves it there. Close it once its sub-cards have shipped.

<!-- drafto-factory-split:$plan_id -->
$(split_ack_lines "$triggers")" | gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file - >>"$LOG_FILE" 2>&1; then
    log "WARNING: posting the split comment on #$issue_num failed; the next tick tries again"
    return 0
  fi
  log "Issue #$issue_num: split into $count sub-cards ($nums)"
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" splitChildren \
    "done:$plan_id:$(echo "$nums" | tr ' ' ',')" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 \
    || log "WARNING: couldn't mark #$issue_num's split done in splitChildren; a later /split of this plan would reuse its sub-cards"
  dir=$(split_dir_for "$issue_num")
  rm -f "$dir/plan-$plan_id.json" "$dir/plan-$plan_id.sha256"
  split_park_parent "$item_id" "$issue_num"
}

# split_card <item-id> <issue> <issue-record-json> <plan-comment-json> <trigger-ids-json>
# The /split of one Plan Review card: the sub-cards come from the cards file a
# run already checked, or from a new splitter run. A cards file saved from an
# earlier version of the plan (a replan keeps the comment id) is split again,
# unless some of its sub-cards are already filed: those finish as saved.
# Never fails the tick.
split_card() {
  local item_id="$1" issue_num="$2" record="$3" plan_json="$4" triggers="${5:-[]}"
  local plan_id plan_body dir cards_file hash_file plan_hash nums nums_re='^[0-9]+( [0-9]+)*$'
  plan_id=$(echo "$plan_json" | jq -r '.id | tostring' 2>/dev/null || echo "")
  plan_body=$(echo "$plan_json" | jq -r '.body // ""' 2>/dev/null || echo "")
  [[ "$plan_id" =~ ^[0-9]+$ ]] || return 0
  log "Issue #$issue_num: /split in comment(s) $(echo "$triggers" | jq -r 'join(", ")' 2>/dev/null || echo "?") → filing the plan's Proposed split"
  if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
    log "DRY-RUN: would split #$issue_num"
    return 0
  fi
  dir=$(split_dir_for "$issue_num")
  if ! mkdir -p "$(dirname "$dir")" || ! { [[ -d "$dir" ]] || mkdir -m 700 "$dir"; }; then
    log "WARNING: can't create $dir; the next tick tries the split again"
    return 0
  fi
  cards_file="$dir/plan-$plan_id.json"
  hash_file="$dir/plan-$plan_id.sha256"
  plan_hash=$(split_plan_hash "$plan_body")
  if [[ -s "$cards_file" && -n "$plan_hash" && "$(cat "$hash_file" 2>/dev/null || true)" != "$plan_hash" ]]; then
    if [[ "$(split_children_record "$issue_num")" == "$plan_id:"* ]]; then
      log "Issue #$issue_num: the plan changed since its sub-cards were saved, but some are filed; finishing the saved split"
    else
      log "Issue #$issue_num: the plan changed since its sub-cards were saved; running the splitter again"
      rm -f "$cards_file" "$hash_file"
    fi
  fi
  if [[ ! -s "$cards_file" ]]; then
    split_write_cards "$issue_num" "$record" "$plan_body" "$triggers" "$cards_file" || return 0
    if ! (umask 077 && printf '%s\n' "$plan_hash" >"$hash_file"); then
      log "WARNING: couldn't save the plan hash to $hash_file; until a sub-card is filed, the next tick may run the splitter again"
    fi
  fi
  nums=$(split_file_children "$issue_num" "$plan_id" "$cards_file") || return 0
  if ! [[ "$nums" =~ $nums_re ]]; then
    log "WARNING: #$issue_num's sub-card numbers came back unreadable; the next tick tries again"
    return 0
  fi
  split_link_children "$issue_num" "$nums"
  split_finish "$item_id" "$issue_num" "$plan_id" "$triggers" "$nums"
}

# ── Follow-up issues: any stage can propose a new issue (ADR-0114) ─────────
# followup_file_from_output <issue> <stage> <output-file>
# A session that wants a new factory issue filed (an operator comment asked
# for one, or it found work outside its card's scope) ends its output with a
# BEGIN/END DRAFTO FOLLOWUP block. This hands that output to
# factory-followup.mjs, which checks each proposal (the issue form's headings,
# the spec gate, the secret scan), files it with a hidden marker, puts it on
# the board (Backlog, which the factory ignores), and notes it on <issue>.
# A gh failure before anything was filed saves the block under
# FOLLOWUP_PENDING_DIR, and followup_retry_pending files it on a later tick.
# A note gh couldn't post is saved there too. [device-account-file] is the
# device account whose password the scan looks for (a device run's own; else
# FACTORY_DEVICE_ACCOUNT_FILE). Output with no block costs one grep and
# touches nothing. Never fails the caller; its stdout stays empty, so it is
# safe inside $(...) callers.
followup_file_from_output() {
  local issue_num="$1" stage="$2" out_file="$3" device_acct="${4:-}" out filed
  [[ "${FACTORY_FOLLOWUP:-1}" == "1" ]] || return 0
  [[ -n "$out_file" && -s "$out_file" ]] || return 0
  grep -qx '[[:space:]]*END DRAFTO FOLLOWUP[[:space:]]*' "$out_file" 2>/dev/null || return 0
  followup_secret_args "$device_acct"
  if ! out=$(node "$SCRIPT_DIR/lib/factory-followup.mjs" file --issue "$issue_num" --stage "$stage" \
      --output "$out_file" --dry-run "${DRY_RUN:-0}" --pending-dir "$FOLLOWUP_PENDING_DIR" \
      "${FOLLOWUP_SECRET_ARGS[@]}" 2>>"$LOG_FILE"); then
    logerr "WARNING: filing #$issue_num's follow-up issues ($stage) failed; see the error above"
    return 0
  fi
  filed=$(echo "$out" | jq -r '[.filed[]?.number | "#\(.)"] | join(" ")' 2>/dev/null || echo "")
  if [[ -n "$filed" ]]; then
    logerr "Issue #$issue_num: filed follow-up issue(s) $filed ($stage)"
  fi
  logerr "Issue #$issue_num: follow-up issues ($stage): $out"
  return 0
}

# followup_secret_args [device-account-file] — sets FOLLOWUP_SECRET_ARGS: the
# secret files whose values a proposal is scanned for (the test account's
# password, the bypass secret, the dev service-role key, the device account's
# password), as verify-report.mjs render reads them. The device account file
# defaults to FACTORY_DEVICE_ACCOUNT_FILE. A file that doesn't exist is passed
# as "": no session can have seen it. One that exists but can't be read makes
# factory-followup.mjs file nothing. A [device-account-file] given here is a
# device run's own (the session did see its password), so it is passed as-is:
# gone or unreadable, the filer fails closed rather than skip that scan.
followup_secret_args() {
  local flag file device_acct="${1:-}" recorded=0
  if [[ -n "$device_acct" ]]; then recorded=1; else device_acct="${FACTORY_DEVICE_ACCOUNT_FILE:-}"; fi
  FOLLOWUP_SECRET_ARGS=()
  for flag in account-file:"$FACTORY_BROWSER_ACCOUNT_FILE" bypass-file:"$FACTORY_VERIFY_BYPASS_FILE" \
      signin-key-file:"$FACTORY_BROWSER_SIGNIN_KEY_FILE" device-account-file:"$device_acct"; do
    file="${flag#*:}"
    if [[ "${flag%%:*}" != device-account-file || "$recorded" -eq 0 ]]; then
      [[ -n "$file" && -e "$file" ]] || file=""
    fi
    FOLLOWUP_SECRET_ARGS+=("--${flag%%:*}" "$file")
  done
}

# followup_note_rejected <issue> <stage> <reason-code> — note on <issue> that
# a proposal was dropped before the filer saw it (factory-followup.mjs
# reject: REJECT_REASONS' fixed words). Posted once (its marker), kept for
# followup_retry_pending when gh fails. Never fails the caller.
followup_note_rejected() {
  local issue_num="$1" stage="$2" reason="$3" out
  [[ "${FACTORY_FOLLOWUP:-1}" == "1" ]] || return 0
  if ! out=$(node "$SCRIPT_DIR/lib/factory-followup.mjs" reject --issue "$issue_num" --stage "$stage" \
      --reason "$reason" --dry-run "${DRY_RUN:-0}" --pending-dir "$FOLLOWUP_PENDING_DIR" 2>>"$LOG_FILE"); then
    logerr "WARNING: noting #$issue_num's dropped follow-up ($stage) failed; see the error above"
    return 0
  fi
  logerr "Issue #$issue_num: dropped follow-up noted ($stage): $out"
  return 0
}

# followup_retry_pending — file the follow-ups, and post the source-card
# notes, a gh failure left pending (followup_file_from_output,
# followup_note_rejected). Entries over a day old are dropped. Never fails the
# tick.
followup_retry_pending() {
  local out
  [[ "${FACTORY_FOLLOWUP:-1}" == "1" ]] || return 0
  [[ -d "$FOLLOWUP_PENDING_DIR" ]] || return 0
  [[ -n "$(find "$FOLLOWUP_PENDING_DIR" -maxdepth 1 \( -name 'issue-*.txt' -o -name 'note-*.md' \) \
      -print 2>/dev/null | head -1)" ]] || return 0
  followup_secret_args
  if ! out=$(node "$SCRIPT_DIR/lib/factory-followup.mjs" retry-pending --pending-dir "$FOLLOWUP_PENDING_DIR" \
      --dry-run "${DRY_RUN:-0}" "${FOLLOWUP_SECRET_ARGS[@]}" 2>>"$LOG_FILE"); then
    log "WARNING: retrying pending follow-up issues failed (non-fatal; retried next tick)"
    return 0
  fi
  log "Pending follow-up issues: $out"
  return 0
}

# oversize_hold <issue> <item-id> <labels-csv> <plan-comment-json>
#   <prior-pr-json|null> <comments-json>
# The oversize hold (ADR-0103). --implement never starts an unsplit oversize
# card: when the approved plan's size marker estimates at least
# FACTORY_PLAN_OVERSIZE_LINES and the issue lacks oversize-approved, the card
# goes back to Plan Review with one 🏭 comment saying how to release it.
# Only a card that hasn't started is held: no prior PR, no worktree slot
# assigned, no implement resume record, no implement run on record
# (implementSessionId, which every implement start writes), and no
# factory/issue-<n> branch on origin (an interactive /drive-issue session may
# have pushed work there and handed the card back without a PR). Not
# lastImplementAt: the Phase A stub writes it without writing code. Not the
# attempts counter: --plan shares it, and a failed replan followed by a noop
# one leaves it above 0 on a card that has never been implemented. A card
# mid-run (a retry after a timeout, a revision back from In Test) never
# bounces. Nor is a
# plan with no size marker, or a dry run (it only logs). The marker carries the
# plan comment id and the estimate, because a replan edits the plan in place:
# a new estimate gets a new comment, the same one never gets a second.
# The comment goes first and the move only once it is on the issue, so a
# failure in either retries on the next tick without a duplicate.
# Exit 0 = held (skip the card this tick), 1 = implement it.
oversize_hold() {
  local issue_num="$1" item_id="$2" labels_csv="${3:-}" plan_json="${4:-null}"
  local prior_pr="${5:-null}" comments_json="${6:-[]}"
  local threshold="${FACTORY_PLAN_OVERSIZE_LINES:-1500}"
  local approved="${OVERSIZE_APPROVED_LABEL:-oversize-approved}"
  local size est cls plan_id marker slots record pr_count remote_head
  [[ "${FACTORY_OVERSIZE_HOLD:-1}" == "1" ]] || return 1
  [[ "$threshold" =~ ^[0-9]+$ && "$threshold" -gt 0 ]] || return 1
  [[ -z "$prior_pr" || "$prior_pr" == "null" ]] || return 1
  [[ ",$labels_csv," != *",$approved,"* ]] || return 1
  size=$(echo "$plan_json" | jq -r '.body // ""' 2>/dev/null \
    | node "$SCRIPT_DIR/lib/plan-size.mjs" 2>>"$LOG_FILE" || echo "null")
  est=$(echo "$size" | jq -r '.estLines // empty' 2>/dev/null || echo "")
  cls=$(echo "$size" | jq -r '.sizeClass // empty' 2>/dev/null || echo "")
  [[ "$est" =~ ^[0-9]+$ ]] || return 1
  [[ "$est" -ge "$threshold" ]] || return 1
  # Started already? A state read that fails can't tell, so the card waits a
  # tick: it neither bounces nor starts.
  if ! slots=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-status \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: #$issue_num: couldn't read the slots for the oversize hold; deferring the card to the next tick"
    return 0
  fi
  if echo "$slots" | jq -e --arg i "$issue_num" \
      '.slots // {} | to_entries | any(((.value.issueNumber // "") | tostring) == $i)' >/dev/null 2>&1; then
    return 1
  fi
  if ! record=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: #$issue_num: couldn't read its state for the oversize hold; deferring the card to the next tick"
    return 0
  fi
  # A resume record, or any implement run on record, means it has started.
  if [[ -n "$(echo "$record" | jq -r \
      '[.implementResumeSession, .implementSessionId]
       | map(select(. != null and . != "")) | first // empty' 2>/dev/null || echo "")" ]]; then
    return 1
  fi
  # The caller defers a card whose find_prior_pr fails, so null means no PR was
  # found. The hold is the one step that sends a card back, so it lists the
  # PRs once more before it does: a failure here defers the card a tick too.
  if ! pr_count=$(gh pr list --repo JakubAnderwald/drafto --head "factory/issue-$issue_num" \
      --state all --json number --jq 'length' 2>>"$LOG_FILE") \
      || ! [[ "$pr_count" =~ ^[0-9]+$ ]]; then
    log "WARNING: #$issue_num: couldn't list its PRs for the oversize hold; deferring the card to the next tick"
    return 0
  fi
  [[ "$pr_count" -eq 0 ]] || return 1
  # Work pushed to the branch without a PR yet (an interactive session's) means
  # it has started too. A failed ls-remote can't tell, so the card waits a tick.
  # It is bounded like a gh call (FACTORY_GH_TIMEOUT_SEC): a stalled transport
  # would otherwise hold the implement lock. A timeout (exit 124) is a failure.
  if ! remote_head=$(node "$SCRIPT_DIR/lib/run-with-timeout.mjs" "${FACTORY_GH_TIMEOUT_SEC:-120}" \
      git -C "$REPO_ROOT" ls-remote --heads origin \
      "refs/heads/factory/issue-$issue_num" 2>>"$LOG_FILE"); then
    log "WARNING: #$issue_num: couldn't check origin for factory/issue-$issue_num for the oversize hold; deferring the card to the next tick"
    return 0
  fi
  if echo "$remote_head" | awk -v r="refs/heads/factory/issue-$issue_num" '$2 == r { found = 1 } END { exit !found }'; then
    return 1
  fi
  if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
    log "DRY-RUN: would hold #$issue_num in Plan Review (the plan estimates ~$est added lines, at least $threshold; no $approved label)"
    return 1
  fi
  plan_id=$(echo "$plan_json" | jq -r '.id // ""' 2>/dev/null || echo "")
  marker="drafto-factory-oversize-hold:${plan_id}:${est}"
  log "Issue #$issue_num: the approved plan estimates ~$est added lines (${cls:-?}), at least $threshold, and the issue has no $approved label → holding it in Plan Review"
  if ! comments_have_marker "$comments_json" "$marker"; then
    if ! gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
        --body "🏭 **Hold — this card is too big to implement in one PR.**

The approved plan estimates ~$est added lines (class ${cls:-?}), at or above \
the factory's oversize threshold of $threshold. PRs that size time out, \
conflict with \`main\` and take the most review rounds, so the factory won't \
start one that hasn't been split. The card is back in **Plan Review**. Either:

- **Split it:** comment \`/split\` to have the factory file the sub-cards from \
the plan's **Proposed split** (or file them yourself), or
- **Run it as-is:** add the **\`$approved\`** label, then drag the card back \
to **In Progress**.

A plain \"approved\" comment doesn't release the hold: it starts a replan, \
which is a paid planner run, and the card stays here. A replan never moves \
the card either: once one brings the estimate under $threshold lines, drag \
the card back to **In Progress** to run it.

<!-- $marker -->" >>"$LOG_FILE" 2>&1; then
      log "WARNING: couldn't post the oversize-hold comment on #$issue_num; holding the card in In Progress until it is posted (next tick)"
      return 0
    fi
  fi
  if ! transition_status "$item_id" "$issue_num" "Plan Review"; then
    log "WARNING: couldn't move #$issue_num back to Plan Review for the oversize hold; the next tick tries again"
  fi
  return 0
}

# Has the issue already received the Phase A implement-stub comment? Used so
# the --implement loop doesn't spam the comment every 5 minutes.
issue_already_impl_stubbed() {
  local comments_json="$1"
  if echo "$comments_json" | jq -e \
      'any(.[]; .body | test("<!-- drafto-factory-impl-phase-a -->"))' >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

# ── Phase B+ helpers (implement / watch) ────────────────────────────────────

# Build the factory_implement bundle. $2 is the approved-plan comment object
# (from extract_plan_comment: {id,user,body,createdAt}) or "null"; $3 is the
# prior-PR object or "null"; $4 is the attempts counter; $7 is the revision
# reply markers, a JSON array of {commentId, marker} ("[]" on a first
# implementation — see revise_replies_check); $8 is the directory the
# implementer writes those replies to (reply_dir_for).
# When the spec says schema changes, the bundle also carries `migrations`
# (implement_migration_versions, ADR-0079): the versions the implementer names
# its new migrations with, in order, clear of main and of every other open
# PR's. When the approved plan mentions docs/adr or an ADR, it also carries
# `adr` (implement_adr_numbers, ADR-0105): the number a new ADR takes, clear
# of main and of every other open PR's. Each is added in a rebuild of its
# own; one that can't be is left null, with a warning: the prompt's fallback
# rules and the conflict pass cover it.
build_implement_bundle() {
  local issue_entry="$1"
  local approved_plan="${2:-null}"
  local prior_pr="${3:-null}"
  local attempts="${4:-0}"
  local revision_comments="${5:-[]}"
  local screenshot_sources="${6:-[]}"
  local reply_markers="${7:-[]}"
  local reply_dir="${8:-}"
  local repo_head_ref input bundle migrations adr extra with_extra own_pr
  repo_head_ref=$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  input=$(jq -n \
    --argjson issue "$issue_entry" \
    --argjson plan "$approved_plan" \
    --argjson priorPr "$prior_pr" \
    --arg attempts "$attempts" \
    --argjson revisionComments "$revision_comments" \
    --argjson screenshotSources "$screenshot_sources" \
    --argjson replyMarkers "$reply_markers" \
    --arg replyDir "$reply_dir" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg repoNwo "JakubAnderwald/drafto" \
    --arg headRef "$repo_head_ref" \
    '{
       kind: "factory_implement",
       issue: $issue,
       approvedPlan: (if $plan == null then null else {
         commentId: ($plan.id),
         url: ("https://github.com/JakubAnderwald/drafto/issues/" + ($issue.number|tostring) + "#issuecomment-" + ($plan.id|tostring)),
         body: ($plan.body // ""),
         createdAt: ($plan.createdAt // null)
       } end),
       priorPr: $priorPr,
       attempts: ($attempts | tonumber? // 0),
       comments: [],
       revisionComments: $revisionComments,
       screenshotSources: $screenshotSources,
       replyMarkers: $replyMarkers,
       replyDir: (if $replyDir == "" then null else $replyDir end),
       config: {
         phase: $phase,
         allowlist: ($allowlist | split(",") | map(ascii_downcase | sub("^\\s+";"") | sub("\\s+$";""))),
         oauthUserEmail: $oauthUserEmail
       },
       repo: { nameWithOwner: $repoNwo, headRef: $headRef }
     }') || return 1
  bundle=$(node "$SCRIPT_DIR/lib/factory-bundle.mjs" <<<"$input") || return 1
  # A revision's own PR: its migrations and ADRs raise the floor instead of
  # being claims.
  own_pr=$(jq -r 'if type == "object" then (.number // "" | tostring) else "" end' \
    <<<"$prior_pr" 2>/dev/null || echo "")
  extra="{}"
  # The spec, as the bundle parses it, decides: the lookup costs a fetch and a
  # gh call per open PR, so only a card that says it changes the schema pays.
  if jq -e '.spec.schemaChanges == true' <<<"$bundle" >/dev/null 2>&1; then
    migrations=$(implement_migration_versions "$own_pr")
    if [[ "$migrations" != "null" ]]; then
      extra=$(jq -c --argjson migrations "$migrations" '. + {migrations: $migrations}' <<<"$extra")
    fi
  fi
  # The same sweep for ADR numbers, paid only by a card whose approved plan
  # mentions an ADR in any case ("a new adr", "docs/adr/", "ADR-0079"): the
  # spec has no field for it. A plan that only cites an existing ADR pays for
  # a sweep it doesn't need, which is cheaper than missing one that adds an ADR.
  if jq -e '(.body // "") | test("docs/adr|\\badrs?\\b"; "i")' <<<"$approved_plan" >/dev/null 2>&1; then
    adr=$(implement_adr_numbers "$own_pr")
    if [[ "$adr" != "null" ]]; then
      extra=$(jq -c --argjson adr "$adr" '. + {adr: $adr}' <<<"$extra")
    fi
  fi
  # Each field is added in its own rebuild, so a problem with one never costs
  # the other.
  local field with_input
  for field in migrations adr; do
    jq -e --arg f "$field" 'has($f)' <<<"$extra" >/dev/null 2>&1 || continue
    if with_input=$(jq -c --argjson extra "$extra" --arg f "$field" '. + {($f): $extra[$f]}' <<<"$input") \
        && with_extra=$(node "$SCRIPT_DIR/lib/factory-bundle.mjs" <<<"$with_input"); then
      input="$with_input"
      bundle="$with_extra"
    elif [[ "$field" == "migrations" ]]; then
      logerr "WARNING: couldn't add the migration versions to the implement bundle; the implementer falls back to the date rule"
    else
      logerr "WARNING: couldn't add the ADR number to the implement bundle; the implementer falls back to the next number on main"
    fi
  done
  printf '%s\n' "$bundle"
}

# implement_migration_versions [<own-pr>] — the `migrations` field of the
# implement bundle (ADR-0079): {mainNewest, ownNewest, versions, claimed} from
# migration-renumber.mjs next-version, which fetches main and lists every open
# PR's migration files. `versions` are the versions the card's new migrations
# take, in order. The implement prompt named `<today>000001_<name>.sql`, so two
# cards implemented the same day picked the same version (#802 and #829).
# <own-pr> is the card's PR on a revision (--own-pr): its migrations aren't
# claims, and every version sorts after its newest, so a revision's new
# migration never reuses or precedes one the PR already has. Prints "null" on
# any failure, with a warning in the log: the prompt then falls back to its
# date rule, and implement_migration_claim_check still catches a clash after
# the run. Never fails the implement. Logs only through logerr, because
# build_implement_bundle's stdout is the bundle.
implement_migration_versions() {
  local own_pr="${1:-}" out own_args=()
  if [[ "$own_pr" =~ ^[0-9]+$ ]]; then
    own_args=(--own-pr "$own_pr")
  fi
  if out=$(node "$SCRIPT_DIR/lib/migration-renumber.mjs" next-version --root "$REPO_ROOT" \
      ${own_args[@]+"${own_args[@]}"} 2>>"$LOG_FILE") \
      && jq -e '(.versions | type) == "array" and (.versions | length) > 0' <<<"$out" >/dev/null 2>&1; then
    jq -c '{mainNewest, ownNewest, versions, claimed, skipped}' <<<"$out"
    return 0
  fi
  logerr "WARNING: couldn't pick a migration version for the implement bundle (see the log); the implementer falls back to the date rule"
  echo "null"
}

# implement_adr_numbers [<own-pr>] — the `adr` field of the implement bundle
# (ADR-0105): {mainNewest, next, own, claimed, skipped} from adr-allocate.mjs
# next-adr, which fetches main and lists the ADR files every open PR adds.
# `next` is the number the card's new ADR takes: one past main's newest, every
# other open PR's and (with <own-pr>, on a revision) the PR's own. Two PRs that
# took the same next free number on main conflicted on the README index once
# one merged. Prints "null" on any failure, with a warning in the log: the
# prompt then falls back to the next number on main, and the conflict pass
# still catches a clash. Never fails the implement. Logs only through logerr,
# because build_implement_bundle's stdout is the bundle.
implement_adr_numbers() {
  local own_pr="${1:-}" out own_args=()
  if [[ "$own_pr" =~ ^[0-9]+$ ]]; then
    own_args=(--own-pr "$own_pr")
  fi
  if out=$(node "$SCRIPT_DIR/lib/adr-allocate.mjs" next-adr --root "$REPO_ROOT" \
      ${own_args[@]+"${own_args[@]}"} 2>>"$LOG_FILE") \
      && jq -e '(.next | type) == "string" and (.next | test("^[0-9]{4}$"))' <<<"$out" >/dev/null 2>&1; then
    jq -c '{mainNewest, next, own, claimed, skipped}' <<<"$out"
    return 0
  fi
  logerr "WARNING: couldn't pick an ADR number for the implement bundle (see the log); the implementer falls back to the next number on main"
  echo "null"
}

# owner_comments_since <comments-json> <since-iso> [<issue>]
# OWNER comments strictly newer than <since-iso>, excluding the factory's own
# marker comments (so a "revising"/"in-test" comment we posted can't be read
# back as fresh feedback). Customer replies forwarded by support-agent step
# 4.5 land under the Mac mini's gh identity (OWNER) with no factory marker.
# Each one therefore goes through the support-forward gate, which keeps only a
# forward whose provenance marker names an allowlisted sender (ADR-0066). Pass
# <issue> so the gate can also check the issue's recorded reporter. With no
# <issue>, only the marker is checked. Prints a JSON array of
# {id,user,body,createdAt}; "[]" if since is empty (no baseline yet → nothing
# counts as feedback).
owner_comments_since() {
  local comments_json="$1"
  local since="$2"
  local issue="${3:-}" owner
  if [[ -z "$since" || "$since" == "null" ]]; then echo "[]"; return 0; fi
  owner=$(echo "$comments_json" | jq -c --arg since "$since" \
    '[ .[] | select(
         (.authorAssociation == "OWNER")
         and ((.createdAt) > $since)
         and (((.body // "") | test("<!-- drafto-factory")) | not)
       ) ]') || return 1
  gate_support_forwards "$owner" "$issue"
}

# Is a comment body pure approval / acknowledgement noise (so it must NOT
# trigger a code revision)? Strips to lowercase alphanumerics and matches a
# small set of approving words; emoji-only / ≤2-char comments are noise too.
# Per the agreed model, approval is the Approved drag — these are skipped, not
# treated as ship signals.
is_noise_comment() {
  local norm
  norm=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -cd '[:alnum:]')
  case "$norm" in
    ""|thanks|thankyou|ty|thx|lgtm|looksgood|looksgreat|great|greatwork|perfect|nice|cool|\
ship|shipit|approved|approve|done|ok|okay|okthanks|yes|yep|yeah|awesome|love|loveit)
      return 0 ;;
  esac
  [[ ${#norm} -le 2 ]]
}

# has_actionable_feedback <comments-json> <since-iso> [<issue>] — exit 0 when
# an OWNER comment newer than <since-iso> (the consumed-feedback high-water
# mark, lastFeedbackAt) is something other than approval noise: the feedback
# that rolls an In Test card back to In Progress. One definition for the In
# Test sweep (don't dispatch a beta for a commit about to be superseded) and
# the Testing sweep (cut verification short). No mark yet → nothing counts.
# <issue> goes on to owner_comments_since's support-forward gate. So a
# stranger's forwarded email can't skip a beta or cut verification short.
has_actionable_feedback() {
  local comments_json="$1" since="$2" issue="${3:-}" new n i
  [[ -n "$since" && "$since" != "null" ]] || return 1
  new=$(owner_comments_since "$comments_json" "$since" "$issue")
  n=$(echo "$new" | jq 'length' 2>/dev/null || echo "0")
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  for ((i=0; i<n; i++)); do
    if ! is_noise_comment "$(echo "$new" | jq -r ".[${i}].body")"; then
      return 0
    fi
  done
  return 1
}

# revise_replies_check <issue> <pr-num> <reply-markers-json> <kind>
# After a revision run, post the implementer's replies, then make sure every
# feedback comment that needed an answer (one {commentId, marker} entry in
# bundle.replyMarkers) has one on the issue, where the reporter asked, instead
# of only in the PR body. Trust the markers, not the directive line (as
# intest_handoff does): for each comment with no reply, post the fixed fallback
# for <kind>, so no comment goes unanswered. <kind> is "noop" (no code change),
# "noop-review" (no code change, but the PR head was never shown at In Test, so
# the card goes through In Review first — revision_noop_to_review), "declined"
# (outside the plan, ADR-0058) or "implemented" (a revision was pushed). No
# entries means the round was all approval noise: nothing to answer. When the
# comments can't be read afterwards, noop, noop-review and declined fail
# OPEN — a fallback for each comment whose reply wasn't posted just now,
# because a rare extra notice beats a reporter hearing nothing — while a pushed
# revision fails closed: its new preview and scenario comment follow anyway.
revise_replies_check() {
  local issue_num="$1" pr_num="$2" markers="${3:-[]}" kind="${4:-noop}"
  local comments n i id marker
  n=$(echo "$markers" | jq 'length' 2>/dev/null || echo "0")
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  [[ "$n" -gt 0 ]] || return 0
  POSTED_REPLY_IDS=" "
  comments=$(fetch_comments_retry "$issue_num") || comments=""
  post_issue_replies "$issue_num" "$comments" "$markers"
  if ! comments=$(fetch_comments_retry "$issue_num"); then
    comments=""
    if [[ "$kind" == "implemented" ]]; then
      log "WARNING: could not read #$issue_num's comments to look for the revision replies; skipping the fallbacks"
      return 0
    fi
    log "WARNING: could not read #$issue_num's comments to look for the revision replies; posting the fallbacks"
  fi
  for ((i=0; i<n; i++)); do
    id=$(echo "$markers" | jq -r ".[${i}].commentId // \"\"" 2>/dev/null || echo "")
    marker=$(echo "$markers" | jq -r ".[${i}].marker // \"\"" 2>/dev/null || echo "")
    [[ "$id" =~ ^[0-9]+$ && -n "$marker" ]] || continue
    if [[ "$POSTED_REPLY_IDS" == *" $id "* ]]; then
      continue
    fi
    if [[ -n "$comments" ]]; then
      if comments_have_marker "$comments" "$marker"; then
        log "Issue #$issue_num: revision reply posted ($marker)"
        continue
      fi
      log "Issue #$issue_num: no revision reply found for $marker; posting the fallback"
    fi
    revise_fallback_reply "$issue_num" "$pr_num" "$id" "$kind"
  done
}

# revise_fallback_reply <issue> <pr-num> <comment-id> <kind> — the fixed notice
# for a feedback comment that got no reply. It links that comment and carries
# its reply marker, so each comment is answered once. Noop, noop-review and
# declined notices also carry drafto-factory-revise-noop.
revise_fallback_reply() {
  local issue_num="$1" pr_num="$2" id="$3" kind="${4:-noop}"
  local about="" details="" headline next="" body markers=""
  if [[ -n "$id" ]]; then
    about="About [your comment](https://github.com/JakubAnderwald/drafto/issues/$issue_num#issuecomment-$id): "
    markers="<!-- drafto-factory-revise-reply-$id -->"
  fi
  case "$kind" in
    declined)
      # Rephrasing an out-of-plan request here would only be declined again.
      headline="The factory declined that as outside this issue's plan, and no reply was found."
      details=" Open a new issue for that work instead of rephrasing it here."
      next="Drag to **Approved** to ship this PR as it is."
      body="${about}The preview is unchanged.$details $next"
      ;;
    implemented)
      headline="A revision was pushed for that, but no reply was found."
      [[ -n "$pr_num" ]] && details=" PR #$pr_num's description records what changed."
      body="${about}The card goes back through review, then comes back for you to test with a new preview.$details"
      ;;
    noop-review)
      # The card is in In Review, not In Test, so there is nothing to drag to
      # Approved yet: its head owes the review gates before it comes back. That
      # head may already hold the requested change (an earlier attempt pushed it
      # and died), so don't say nothing changed or ask for the comment again now.
      headline="This run made no new code change, and no reply was found."
      [[ -n "$pr_num" ]] && details=" PR #$pr_num's description may record what changed."
      body="${about}The PR's current commit, which may already hold a change from an earlier attempt, hasn't been through review yet. So the card goes through **In Review** first, then comes back for you to test with a new preview.$details If that preview doesn't cover your comment, comment again then."
      ;;
    *)
      headline="No code change was made for that, and no reply was found."
      if [[ -n "$pr_num" ]]; then
        details=" If you asked a question or for a check, the run may have left notes in PR #$pr_num's description; if not, comment again."
      fi
      next="Drag to **Approved** to ship it, or comment a more specific change."
      body="${about}The preview is unchanged.$details $next"
      ;;
  esac
  if [[ "$kind" != "implemented" ]]; then
    [[ -n "$markers" ]] && markers+=$'\n'
    markers+="<!-- drafto-factory-revise-noop -->"
  fi
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "🏭 **$headline**

$body

$markers" >>"$LOG_FILE" 2>&1 || true
}

# worktree_untouched <worktree> <pr-head> — exit 0 only when the worktree holds
# nothing the PR lacks: HEAD is <pr-head> or an ancestor of it (a worktree
# merely behind, because someone else pushed, is fine) and `git status` is
# clean. Fails closed: an empty <pr-head>, or any git error (such as <pr-head>
# not being in the local object store), counts as touched.
worktree_untouched() {
  local wt="$1" pr_head="$2" local_head status
  [[ -n "$pr_head" ]] || return 1
  local_head=$(git -C "$wt" rev-parse HEAD 2>>"$LOG_FILE") || return 1
  if [[ "$local_head" != "$pr_head" ]]; then
    git -C "$wt" merge-base --is-ancestor "$local_head" "$pr_head" 2>>"$LOG_FILE" || return 1
  fi
  status=$(git -C "$wt" status --porcelain 2>>"$LOG_FILE") || return 1
  [[ -z "$status" ]]
}

# worktree_within_head <issue> <pr-head> — 0 when nothing local for issue <n> is
# missing from the PR: its worktree's HEAD or, with no worktree, the kept local
# branch factory/issue-<n> (which worktree-cli re-attaches) is <pr-head> or
# behind it. Then the behind-main gate may update the branch, and a waiting card
# may give up its worktree, without diverging or stranding a commit (ADR-0070).
# Uncommitted leftovers don't count: worktree-cli snapshots them. When
# <pr-head> isn't in the local object store (a push from elsewhere), GitHub's
# compare API answers instead; nothing is fetched. A local commit GitHub
# doesn't know was never pushed, so it counts as ahead.
worktree_within_head() {
  local issue_num="$1" pr_head="$2" wt repo local_head status
  wt="$REPO_ROOT/worktrees/factory-issue-$issue_num"
  if [[ -e "$wt/.git" ]]; then
    repo="$wt"
    local_head=$(git -C "$wt" rev-parse HEAD 2>>"$LOG_FILE") || return 1
  else
    repo="$REPO_ROOT"
    local_head=$(git -C "$REPO_ROOT" rev-parse --verify --quiet \
      "refs/heads/factory/issue-$issue_num" 2>/dev/null) || return 0
  fi
  [[ -n "$pr_head" ]] || return 1
  [[ "$local_head" == "$pr_head" ]] && return 0
  if git -C "$repo" cat-file -e "$pr_head^{commit}" 2>/dev/null; then
    git -C "$repo" merge-base --is-ancestor "$local_head" "$pr_head" 2>>"$LOG_FILE"
    return
  fi
  status=$(gh api "repos/JakubAnderwald/drafto/compare/$local_head...$pr_head" \
    --jq '.status' 2>>"$LOG_FILE") || return 1
  [[ "$status" == "ahead" || "$status" == "identical" ]]
}

# revision_return_to_test <issue> <item-id> <pr-head> <item-labels> <pr-num>
#   <reply-markers-json> <feedback-mark> <kind>
# A revision run ended with the PR unchanged: <kind> "noop" (the feedback
# needed no code change) or "declined" (it was outside the plan, ADR-0058).
# The existing PR + preview are still valid, so re-present it instead of
# re-running CI: in Testing when this commit still owes a verification report
# (ADR-0053), otherwise in In Test. A failed move to Testing falls back to In
# Test. Then mark the feedback consumed, reset attempts and check for the
# implementer's replies. Back in In Test the card holds no slot (ADR-0070), so
# it frees its slot and worktree here, before the --implement sweep reaches the
# next card, rather than at the next tick's cleanup sweep. Only once the move
# landed: a card still in In Progress keeps them for the next tick.
revision_return_to_test() {
  local issue_num="$1" item_id="$2" pr_head="$3" labels="$4" pr_num="$5"
  local markers="$6" mark="$7" kind="$8" target="In Test" state in_test=0
  if verify_target_status "$issue_num" "$pr_head" "$labels" \
      && transition_status "$item_id" "$issue_num" "Testing"; then
    target="Testing"
    # Start this commit's round now, as verify_enter does: a round left in
    # state would otherwise decide for it (an older commit's reads as "head
    # moved", this one's carries an expired hold-cap clock).
    state=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
    verify_begin_round "$issue_num" "$pr_head" \
      "$(verify_cr_note "$issue_num" "$pr_head" "$state")" "$state"
  elif transition_status "$item_id" "$issue_num" "In Test"; then
    in_test=1
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastFeedbackAt "$mark" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$issue_num" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  revise_replies_check "$issue_num" "$pr_num" "$markers" "$kind"
  if [[ "$in_test" -eq 1 ]]; then
    release_slot_and_worktree "$issue_num"
  fi
  log "Issue #$issue_num: revision $kind; returned to $target"
}

# revision_noop_route <issue> <item-id> <slot> <pr-head> <item-labels> <pr-num>
#   <reply-markers-json> <feedback-mark> <affected-csv> <parity-override>
# Where a revision noop goes. Only the head the reporter was shown at In Test
# (intestCommentSha) goes back there, through revision_return_to_test, as for
# a declined revision (ADR-0058), though unlike declined the head isn't re-read
# after the run. Any other head never went through In Review's gates: an
# earlier attempt pushed it and died before reporting, or someone else pushed.
# No recorded head means the card was never shown at In Test (one dragged out
# of Blocked before it got there). Either goes through In Review first
# (revision_noop_to_review) rather than Blocked, because the work itself is fine.
revision_noop_route() {
  local issue_num="$1" item_id="$2" slot="$3" pr_head="$4" labels="$5" pr_num="$6"
  local markers="$7" mark="$8" affected="$9" override="${10}" shown shown_note
  shown=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.intestCommentSha // ""' 2>/dev/null || echo "")
  if [[ -n "$shown" && "$shown" == "$pr_head" ]]; then
    revision_return_to_test "$issue_num" "$item_id" "$pr_head" "$labels" "$pr_num" \
      "$markers" "$mark" noop
    return 0
  fi
  shown_note="${shown:0:12}"
  [[ -n "$shown_note" ]] || shown_note="none recorded"
  log "Issue #$issue_num: revision noop on PR head ${pr_head:0:12}, but In Test was shown $shown_note; routing through In Review"
  revision_noop_to_review "$issue_num" "$item_id" "$slot" "$pr_num" "$markers" "$mark" \
    "$affected" "$override"
}

# revision_noop_to_review <issue> <item-id> <slot> <pr-num> <reply-markers-json>
#   <feedback-mark> <affected-csv> <parity-override>
# A revision noop on a PR head that was never shown at In Test. It owes In
# Review's gates, as a pushed revision does: the parity post-check first (a
# violation parks the card in Blocked and leaves the feedback unconsumed), then
# In Review, where --watch runs CI, the code review and a new In Test scenario.
# The feedback is consumed (the noop said no code change was needed), attempts
# and the behind-main budget reset and the replies checked. The slot and
# worktree stay for --watch.
revision_noop_to_review() {
  local issue_num="$1" item_id="$2" slot="$3" pr_num="$4" markers="$5" mark="$6"
  local affected="$7" override="$8"
  implement_parity_gate "$item_id" "$issue_num" "$slot" "$pr_num" "$affected" "$override" \
    || return 0
  transition_status "$item_id" "$issue_num" "In Review" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastFeedbackAt "$mark" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$issue_num" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  # A new In Review stint starts here, with a fresh behind-main budget
  # (ADR-0070), as on the implemented arm. A move to Blocked doesn't reset it, so
  # a card dragged back out of Blocked could otherwise arrive with it spent.
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" branchUpdates "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  revise_replies_check "$issue_num" "$pr_num" "$markers" noop-review
  log "Issue #$issue_num: revision noop on an unshown head → In Review (slot $slot retained for --watch)"
}

# implement_park_blocked <item-id> <issue> <slot> <reason> — move an --implement
# card to Blocked for a human, release its slot and remove its worktree (the
# branch stays). <reason> is recorded as lastError.
implement_park_blocked() {
  local item_id="$1" issue_num="$2" slot="$3" reason="$4"
  transition_status "$item_id" "$issue_num" "Blocked" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastError "$reason" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$slot" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/worktree-cli.mjs" remove --issue "$issue_num" --root "$REPO_ROOT" --force >>"$LOG_FILE" 2>&1 || true
  log "Issue #$issue_num: $reason → Blocked; slot $slot released"
}

# ── Implement deadline + session resume (ADR-0084) ──────────────────────────
# implement_runtime_facts <start-epoch> <resumed 0|1> <worktree-cli add JSON>
#   <worktree path> [<effort>] — the "Run-time facts" JSON the implementer gets
# after its bundle: its deadlines (the cap from <start-epoch>; the soft deadline
# FACTORY_IMPLEMENT_SOFT_MARGIN_MIN before it, the margin clamped to the cap
# minus 5 minutes), the --effort this run was started at (default
# FACTORY_EFFORT; the prompt's Revision runs section keys off it, so
# FACTORY_REVISION_EFFORT=ultracode alone restores Workflows on revisions,
# ADR-0101) and what an earlier attempt left in the worktree. The prompt's Time
# budget section documents every key, and a test pins them to it.
# Prints nothing on failure; the caller then leaves the block out.
implement_runtime_facts() {
  local start="$1" resumed="$2" wt_json="$3" wt_path="$4" effort="${5:-${FACTORY_EFFORT:-ultracode}}" cap_min margin max_margin branch base unpushed uncommitted porcelain
  cap_min=$(( IMPLEMENT_TIMEOUT_SEC / 60 ))
  margin="$FACTORY_IMPLEMENT_SOFT_MARGIN_MIN"
  max_margin=$(( cap_min - 5 ))
  [[ "$max_margin" -ge 0 ]] || max_margin=0
  [[ "$margin" -le "$max_margin" ]] || margin="$max_margin"
  # Unpushed: ahead of the PR branch on origin when it has one, else of main.
  branch=$(echo "$wt_json" | jq -r '.branch // ""' 2>/dev/null || echo "")
  base="origin/main"
  if [[ -n "$branch" ]] && git -C "$wt_path" rev-parse --verify -q "refs/remotes/origin/$branch" >/dev/null 2>&1; then
    base="refs/remotes/origin/$branch"
  fi
  unpushed=$(git -C "$wt_path" rev-list --count "$base..HEAD" 2>/dev/null || echo "")
  [[ "$unpushed" =~ ^[0-9]+$ ]] || unpushed="null"
  # null, not 0, when git can't say (an index.lock a killed run left behind).
  uncommitted="null"
  if porcelain=$(git -C "$wt_path" status --porcelain 2>/dev/null); then
    uncommitted=$(printf '%s' "$porcelain" | awk 'END { print NR }')
    [[ "$uncommitted" =~ ^[0-9]+$ ]] || uncommitted="null"
  fi
  jq -n --argjson start "$start" --argjson cap "$IMPLEMENT_TIMEOUT_SEC" --argjson margin "$margin" \
    --argjson resumed "$resumed" --argjson unpushed "$unpushed" --argjson uncommitted "$uncommitted" \
    --arg effort "$effort" --argjson wt "${wt_json:-null}" '{
      capMinutes: ($cap / 60 | floor),
      startedAt: ($start | todate),
      softDeadlineAt: ($start + $cap - $margin * 60 | todate),
      hardDeadlineAt: ($start + $cap | todate),
      resumed: ($resumed == 1),
      effort: $effort,
      worktree: {
        reused: ($wt.reused == true),
        leftoversRef: ($wt.leftoversRef // null),
        unpushedCommits: $unpushed,
        uncommittedChanges: $uncommitted
      }
    }' 2>>"$LOG_FILE" || true
}

# implement_resume_decide <issue> <worktree path> <worktree-cli add JSON>
#   <prior-pr JSON> <plan comment JSON> <revision comments JSON>
#   [<issue record JSON>] [<issue comments JSON>] — at an
# implement start, decide whether this run resumes the session a stopped run
# recorded (implement-resume.mjs decide), and clear that record whatever the
# answer, so a timeout chain resumes at most once. Sets:
#   IMPL_TASK_KEY       "plan:<id>@<digest>|rev:…|issue:<digest>|phase:<phase>",
#                       for implement_mark_resumable
#   IMPL_RESUMED        1 when resuming, else 0
#   IMPL_SESSION_FLAG   --resume or --session-id
#   IMPL_SESSION_ID     the recorded session, or a new uuid
#   IMPL_FEEDBACK_DIGEST  hash of the reporter's comments in the snapshot, for
#                       implement_mark_resumable
#   IMPL_RESUME_PRE_HEAD  the PR head before the chain's first run ("" = it had
#                       no PR): the caller's CHAIN_PRE_HEAD_OID on a resume
# A resume needs the record cleared first: if the clear fails, the run is
# fresh. Returns 1 only when no session id could be made at all.
implement_resume_decide() {
  local issue_num="$1" wt_path="$2" wt_json="$3" prior_pr="$4" plan_json="$5" revisions="$6"
  local issue_json="${7:-}" comments_json="${8:-[]}" record head tree pr_state
  local decision resume_sid="" reason detail
  IMPL_RESUMED=0
  IMPL_SESSION_FLAG="--session-id"
  IMPL_RESUME_PRE_HEAD=""
  IMPL_SESSION_ID=$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]') || IMPL_SESSION_ID=""
  if ! [[ "$IMPL_SESSION_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    IMPL_SESSION_ID=$(node -e 'process.stdout.write(require("node:crypto").randomUUID())' 2>>"$LOG_FILE") || IMPL_SESSION_ID=""
  fi
  if ! [[ "$IMPL_SESSION_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    log "ERROR: #$issue_num: could not make a claude session id (uuidgen and node both failed)"
    return 1
  fi
  # The key hashes the plan's, each feedback comment's and the issue's body
  # (the spec, which every fresh bundle reads again): an edit in place keeps an
  # id but must still start a fresh session. It names the phase too: a session
  # started under another FACTORY_PHASE holds that phase's scope. The comments are the raw GitHub
  # ones ({id, body}), as fetch_issue_comments gives them.
  IMPL_TASK_KEY=$(node "$SCRIPT_DIR/lib/implement-resume.mjs" task-key \
    --plan-comment "${plan_json:-null}" --revision-comments "${revisions:-[]}" \
    --issue-record "${issue_json:-null}" --phase "${PHASE:-}" 2>>"$LOG_FILE") || IMPL_TASK_KEY=""
  record=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE") || record=""
  head=$(git -C "$wt_path" rev-parse HEAD 2>>"$LOG_FILE") || head=""
  tree=$(node "$SCRIPT_DIR/lib/implement-resume.mjs" worktree-digest --path "$wt_path" 2>>"$LOG_FILE") || tree=""
  pr_state=$(echo "$prior_pr" | jq -r '.state // ""' 2>/dev/null || echo "")
  # The reporter's comments in this tick's snapshot, the one the bundle is
  # built from: a resume needs the stopped run's to match exactly.
  IMPL_FEEDBACK_DIGEST=$(printf '%s' "${comments_json:-[]}" | node "$SCRIPT_DIR/lib/implement-resume.mjs" \
    feedback-digest 2>>"$LOG_FILE") || IMPL_FEEDBACK_DIGEST=""
  decision=$(node "$SCRIPT_DIR/lib/implement-resume.mjs" decide --record "${record:-null}" \
    --worktree "$wt_json" --head "$head" --tree-digest "$tree" --task-key "$IMPL_TASK_KEY" --pr-state "$pr_state" \
    --feedback-digest "$IMPL_FEEDBACK_DIGEST" \
    --enabled "$FACTORY_IMPLEMENT_RESUME" --max-age-min "$FACTORY_IMPLEMENT_RESUME_MAX_AGE_MIN" \
    2>>"$LOG_FILE") || decision=""
  if [[ "$(echo "$decision" | jq -r '.resume // false' 2>/dev/null || echo false)" == "true" ]]; then
    resume_sid=$(echo "$decision" | jq -r '.sessionId // ""' 2>/dev/null || echo "")
    IMPL_RESUME_PRE_HEAD=$(echo "$decision" | jq -r '.preHead // ""' 2>/dev/null || echo "")
  fi
  if ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:implement-resume-clear "$issue_num" \
      --session-id "${resume_sid:-$IMPL_SESSION_ID}" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    if [[ -n "$resume_sid" ]]; then
      log "WARNING: #$issue_num: could not clear the resume record; running a fresh session so it can't be resumed twice"
      resume_sid=""
      IMPL_RESUME_PRE_HEAD=""
    fi
  fi
  if [[ -n "$resume_sid" ]]; then
    IMPL_RESUMED=1
    IMPL_SESSION_FLAG="--resume"
    IMPL_SESSION_ID="$resume_sid"
    log "Issue #$issue_num: resume session $IMPL_SESSION_ID (worktree head ${head:0:12} and files unchanged; PR head before the first run: ${IMPL_RESUME_PRE_HEAD:-none})"
  else
    reason=$(echo "$decision" | jq -r '.reason // "decision failed"' 2>/dev/null || echo "decision failed")
    detail=$(echo "$decision" | jq -r '.detail // ""' 2>/dev/null || echo "")
    log "Issue #$issue_num: fresh session $IMPL_SESSION_ID (no resume: ${reason:-decision failed}${detail:+, $detail})"
  fi
  return 0
}

# implement_mark_resumable <issue> <worktree path> <session> <task key>
#   <pre-head> <pre-head known 0|1> <why> <feedback digest> — record that this run's session may
# be resumed by the next attempt: a fresh run that hit the wall cap or stopped
# with action=incomplete, or any run the session limit stopped. Not when resuming is off, nor when the PR head
# before the run is unknown: a resumed run inherits that head as its baseline.
implement_mark_resumable() {
  local issue_num="$1" wt_path="$2" session="$3" key="$4" pre_head="$5" pre_known="$6" why="$7"
  local feedback="${8:-}" head tree
  [[ "$FACTORY_IMPLEMENT_RESUME" == "1" ]] || return 0
  if [[ "$pre_known" != "1" ]]; then
    log "Issue #$issue_num: session $session not resumable ($why): the PR head before the run is unknown"
    return 0
  fi
  head=$(git -C "$wt_path" rev-parse HEAD 2>>"$LOG_FILE") || head=""
  # What the session left uncommitted: the next start resumes only if it's
  # still exactly this (implement-resume.mjs worktree-digest).
  tree=$(node "$SCRIPT_DIR/lib/implement-resume.mjs" worktree-digest --path "$wt_path" 2>>"$LOG_FILE") || tree=""
  if node "$SCRIPT_DIR/lib/state-cli.mjs" factory:implement-resume-set "$issue_num" \
      --session "$session" --head "$head" --tree-digest "$tree" --key "$key" --pre-head "$pre_head" \
      --feedback-digest "$feedback" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    log "Issue #$issue_num: recorded resumable session $session ($why; worktree head ${head:0:12})"
  else
    log "WARNING: #$issue_num: could not record session $session as resumable ($why); the next attempt runs fresh"
  fi
}

# implement_head_landed <worktree path> <issue> <PR head sha> — exit 0 when
# everything the worktree committed reached the PR's branch: its HEAD is the PR
# head GitHub reported, or an ancestor of the branch head origin holds now.
# That head is fetched (bounded) and read from the fetched ref rather than
# taken from <PR head>: GitHub's PR view can lag a push by seconds (ADR-0076),
# and fetching objects alone wouldn't refresh it. Exit 1 when it isn't, or
# when anything can't be read: the caller then doesn't advance the card.
implement_head_landed() {
  local wt="$1" issue="$2" pr_head="$3" local_head branch_head
  local_head=$(git -C "$wt" rev-parse HEAD 2>>"$LOG_FILE") || return 1
  [[ -n "$pr_head" && "$local_head" == "$pr_head" ]] && return 0
  node "$SCRIPT_DIR/lib/run-with-timeout.mjs" 120 git -C "$wt" fetch -q origin \
    "+refs/heads/factory/issue-$issue:refs/remotes/origin/factory/issue-$issue" >>"$LOG_FILE" 2>&1 || return 1
  branch_head=$(git -C "$wt" rev-parse -q --verify "refs/remotes/origin/factory/issue-$issue^{commit}" 2>>"$LOG_FILE") || return 1
  [[ -n "$branch_head" ]] || return 1
  git -C "$wt" merge-base --is-ancestor "$local_head" "$branch_head" 2>>"$LOG_FILE"
}

# implement_resume_never_started <session> <since-iso> <start-epoch> — exit 0
# when a resumed run ended within 180 s without its session answering once
# (implement-resume.mjs started): the resume never got going, so it spends no
# attempt and the next tick runs fresh (its record is already cleared). Exit 1
# otherwise, and on any doubt, so the attempt is spent as before.
implement_resume_never_started() {
  local session="$1" since="$2" start="$3" out
  [[ "$start" =~ ^[0-9]+$ ]] || return 1
  # IMPL_END_EPOCH: a collected detached run's end (ADR-0085), else now.
  [[ $(( ${IMPL_END_EPOCH:-$(date +%s)} - start )) -lt 180 ]] || return 1
  out=$(node "$SCRIPT_DIR/lib/implement-resume.mjs" started --session-id "$session" \
    --since "$since" 2>>"$LOG_FILE") || return 1
  [[ "$(echo "$out" | jq -r '.started' 2>/dev/null || echo "")" == "false" ]]
}

# implement_migration_claim_check <issue> <pr-num> <head-sha> <new-since>
#   <claimed-json> — the --implement post-check for migration versions
# (ADR-0079), run after the parity post-check. The bundle gave the implementer
# versions clear of every open PR's, but an implementer that ignored them, or
# needed more than the list had, can still share one. migration_renumber_gate
# (mode "claimed") renames this PR's migrations, with the same proven-mechanical
# commit and comment as ADR-0077, when:
#   - one this PR adds has a version an open PR with a LOWER number also adds:
#     the newer PR moves, the older one never does; or
#   - one this run added (not in <new-since>, the PR head before the run; "all"
#     for a brand-new PR) has a version ANY open PR adds.
# <head-sha> is the PR head bash read after the run (POST_HEAD_OID on a
# revision); empty reads it here. <claimed-json> is the bundle's claims, so the
# open PRs aren't swept again; empty (no claims in the bundle) sweeps them.
# Implement runs one card at a time under the loop lock, so two cards can't
# both move. It doesn't spend migrationRenumbers: one post-check per implement
# run bounds it. It never blocks the implement: a rename that needs a person or
# an error is logged and the card goes on to In Review; the merge-time gate
# catches the clash once the other PR merges. Always returns 0.
implement_migration_claim_check() {
  local issue_num="$1" pr_num="$2" head_sha="${3:-}" new_since="${4:-}" claimed_json="${5:-}"
  if [[ -z "$head_sha" ]]; then
    head_sha=$(pr_head_oid "$pr_num")
  fi
  migration_renumber_gate "$issue_num" "$pr_num" "$head_sha" "In Progress" "" claimed \
    "$claimed_json" "$new_since" || true
  case "$MIGRATION_RENUMBER_RESULT" in
    clean|renumbered) ;;
    *)
      log "Issue #$issue_num: migration version post-check on PR #$pr_num ended '$MIGRATION_RENUMBER_RESULT'; going on (the merge-time renumber catches a clash later)"
      ;;
  esac
  return 0
}

# implement_parity_gate <item-id> <issue> <slot> <pr-num> <affected-csv>
#   <parity-override>
# The --implement parity / phase post-check (parity_violation) on PR <pr-num>'s
# diff, run before a card moves to In Review: after a pushed revision or a
# fresh PR, and after a revision noop on an unshown head. A transient
# `gh pr diff` failure must not masquerade as a violation, so the check is only
# enforced when the file list came back. On a violation it comments, parks the
# card in Blocked, releases the slot and removes the worktree (the PR stays
# open), then returns 1. Otherwise it returns 0 and changes nothing.
implement_parity_gate() {
  local item_id="$1" issue_num="$2" slot="$3" pr_num="$4" affected="$5" override="$6"
  local diff_files violation
  if diff_files=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
    violation=$(parity_violation "$affected" "$override" "$diff_files")
  else
    log "WARNING: gh pr diff failed for PR #$pr_num; skipping parity post-check this tick"
    violation=""
  fi
  [[ -n "$violation" ]] || return 0
  log "Issue #$issue_num: parity post-check failed: $violation → Blocked"
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "🏭 **Parity post-check failed.**

$violation

The PR is left open for inspection. Correct the platform coverage, or for \
legitimate single-platform work apply a \`parity:<platform>-only\` label and \
drag the card back to **In Progress**.

<!-- drafto-factory-parity-violation -->" >>"$LOG_FILE" 2>&1 || true
  transition_status "$item_id" "$issue_num" "Blocked" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$slot" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/worktree-cli.mjs" remove --issue "$issue_num" --root "$REPO_ROOT" --force >>"$LOG_FILE" 2>&1 || true
  return 1
}

# Build the factory_watch bundle. $2 approved-plan obj|null, $3 prior-PR obj,
# $4 CI summary text, $5 unresolved-comments JSON array, $6 attempts,
# $7 screenshot-sources (full issue-comment thread) JSON array,
# $8 unresolved review threads JSON array (from fetch_review_threads),
# $9 the conflict pass's `worktree-cli.mjs merge-main` result, or empty.
build_watch_bundle() {
  local issue_entry="$1"
  local approved_plan="${2:-null}"
  local prior_pr="${3:-null}"
  local ci_summary="${4:-}"
  local unresolved="${5:-[]}"
  local attempts="${6:-0}"
  local screenshot_sources="${7:-[]}"
  local review_threads="${8:-[]}"
  local merge_conflict="${9:-null}"
  local repo_head_ref
  repo_head_ref=$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  jq -n \
    --argjson issue "$issue_entry" \
    --argjson plan "$approved_plan" \
    --argjson priorPr "$prior_pr" \
    --arg ciSummary "$ci_summary" \
    --argjson unresolved "$unresolved" \
    --argjson reviewThreads "$review_threads" \
    --argjson mergeConflict "$merge_conflict" \
    --argjson screenshotSources "$screenshot_sources" \
    --arg attempts "$attempts" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg repoNwo "JakubAnderwald/drafto" \
    --arg headRef "$repo_head_ref" \
    '{
       kind: "factory_watch",
       issue: $issue,
       approvedPlan: (if $plan == null then null else {
         commentId: ($plan.id),
         url: ("https://github.com/JakubAnderwald/drafto/issues/" + ($issue.number|tostring) + "#issuecomment-" + ($plan.id|tostring)),
         body: ($plan.body // ""),
         createdAt: ($plan.createdAt // null)
       } end),
       priorPr: $priorPr,
       ciSummary: $ciSummary,
       unresolvedComments: $unresolved,
       reviewThreads: $reviewThreads,
       mergeConflict: $mergeConflict,
       comments: [],
       screenshotSources: $screenshotSources,
       attempts: ($attempts | tonumber? // 0),
       config: {
         phase: $phase,
         allowlist: ($allowlist | split(",") | map(ascii_downcase | sub("^\\s+";"") | sub("\\s+$";""))),
         oauthUserEmail: $oauthUserEmail
       },
       repo: { nameWithOwner: $repoNwo, headRef: $headRef }
     }' \
    | node "$SCRIPT_DIR/lib/factory-bundle.mjs"
}

# Build the factory_review bundle for the code-review stage. $2 approved-plan
# obj|null, $3 prior-PR obj, $4 raw PR diff, $5 changed-file list, $6 head SHA,
# $7 the PR's file listing (pr_file_stats; "" when it couldn't be fetched).
# Deliberately carries no comment thread — the reviewer judges the diff, not the
# conversation about it.
#
# The diff and the file lists reach jq through files (--rawfile), never argv: a
# diff of about 1 MB or more passed with --arg made jq's exec fail with E2BIG
# (macOS's ARG_MAX). factory-bundle.mjs then decides
# whether the reviewer gets the diff inline or the file list (reviewDiffMode),
# so truncateDiff's limits live in one place.
build_review_bundle() {
  local issue_entry="$1"
  local approved_plan="${2:-null}"
  local prior_pr="${3:-null}"
  local pr_diff="${4:-}"
  local pr_files="${5:-}"
  local head_sha="${6:-}"
  local pr_file_stats="${7:-}"
  local repo_head_ref tmp_dir rc=0
  repo_head_ref=$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  tmp_dir=$(mktemp -d -t factory-review-bundle.XXXXXX) || return 1
  printf '%s' "$pr_diff" >"$tmp_dir/diff"
  printf '%s' "$pr_files" >"$tmp_dir/files"
  printf '%s' "$pr_file_stats" >"$tmp_dir/stats"
  jq -n \
    --argjson issue "$issue_entry" \
    --argjson plan "$approved_plan" \
    --argjson priorPr "$prior_pr" \
    --rawfile prDiff "$tmp_dir/diff" \
    --rawfile prFiles "$tmp_dir/files" \
    --rawfile prFileStats "$tmp_dir/stats" \
    --arg headSha "$head_sha" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg repoNwo "JakubAnderwald/drafto" \
    --arg headRef "$repo_head_ref" \
    '{
       kind: "factory_review",
       issue: $issue,
       approvedPlan: (if $plan == null then null else {
         commentId: ($plan.id),
         url: ("https://github.com/JakubAnderwald/drafto/issues/" + ($issue.number|tostring) + "#issuecomment-" + ($plan.id|tostring)),
         body: ($plan.body // ""),
         createdAt: ($plan.createdAt // null)
       } end),
       priorPr: $priorPr,
       prDiff: $prDiff,
       prFiles: $prFiles,
       prFileStats: $prFileStats,
       headSha: $headSha,
       config: {
         phase: $phase,
         allowlist: ($allowlist | split(",") | map(ascii_downcase | sub("^\\s+";"") | sub("\\s+$";""))),
         oauthUserEmail: $oauthUserEmail
       },
       repo: { nameWithOwner: $repoNwo, headRef: $headRef }
     }' \
    | node "$SCRIPT_DIR/lib/factory-bundle.mjs" || rc=$?
  rm -rf "$tmp_dir"
  return "$rc"
}

# Build the factory_intest bundle for the In Review → In Test hand-off. $2
# approved-plan obj|null, $3 prior-PR obj, $4 raw PR diff, $5 changed-file list,
# $6 platforms JSON, $7 preview URL, $8 advisory text, $9 beta-dispatch JSON,
# ${10} head SHA, ${11} full issue-comment thread JSON, ${12} CodeRabbit coverage
# note (ADR-0036; "" when the commit was covered or the lane is off).
#
# The stage the scenario is written at comes from the INTEST_STAGE env var
# (`intest`, the default, or `testing` when the card is entering the Testing
# column, ADR-0053), not from a 13th argument: callers set it as a prefix on the
# one intest_handoff call that needs it, and every other call site, and the
# tests pinning this signature, stay as they are.
build_intest_bundle() {
  local issue_entry="$1"
  local approved_plan="${2:-null}"
  local prior_pr="${3:-null}"
  local pr_diff="${4:-}"
  local pr_files="${5:-}"
  local platforms="${6:-{\}}"
  local preview_url="${7:-}"
  local advisory="${8:-}"
  local beta_dispatch="${9:-null}"
  local head_sha="${10:-}"
  local comments="${11:-[]}"
  local cr_coverage_note="${12:-}"
  # ${13}: the incremental-rewrite settings (ADR-0082), {enabled, rounds,
  # maxLines, fullEvery, diffDir}; factory-bundle.mjs decides the mode from
  # them. "null" (the default) is the full mode.
  local scenario="${13:-null}"
  local repo_head_ref device_lane
  repo_head_ref=$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")
  # The Testing scenario says how long the card waits (ADR-0113): the device
  # lane holds it until its emulator / simulator runs finish.
  device_lane=$(verify_device_lane_applies "${INTEST_STAGE:-intest}" "$platforms" 2>/dev/null) || true
  [[ "$device_lane" == "true" ]] || device_lane=false
  jq -n \
    --argjson issue "$issue_entry" \
    --argjson plan "$approved_plan" \
    --argjson priorPr "$prior_pr" \
    --arg prDiff "$pr_diff" \
    --arg prFiles "$pr_files" \
    --argjson platforms "$platforms" \
    --arg previewUrl "$preview_url" \
    --arg advisory "$advisory" \
    --arg crCoverageNote "$cr_coverage_note" \
    --argjson betaDispatch "$beta_dispatch" \
    --arg headSha "$head_sha" \
    --argjson comments "$comments" \
    --argjson scenario "$scenario" \
    --arg stage "${INTEST_STAGE:-intest}" \
    --argjson deviceLane "$device_lane" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg repoNwo "JakubAnderwald/drafto" \
    --arg headRef "$repo_head_ref" \
    '{
       kind: "factory_intest",
       stage: $stage,
       deviceLane: $deviceLane,
       issue: $issue,
       approvedPlan: (if $plan == null then null else {
         commentId: ($plan.id),
         url: ("https://github.com/JakubAnderwald/drafto/issues/" + ($issue.number|tostring) + "#issuecomment-" + ($plan.id|tostring)),
         body: ($plan.body // ""),
         createdAt: ($plan.createdAt // null)
       } end),
       priorPr: $priorPr,
       prDiff: $prDiff,
       prFiles: $prFiles,
       platforms: $platforms,
       previewUrl: $previewUrl,
       advisory: $advisory,
       crCoverageNote: $crCoverageNote,
       betaDispatch: $betaDispatch,
       headSha: $headSha,
       comments: [],
       screenshotSources: $comments,
       scenario: $scenario,
       config: {
         phase: $phase,
         allowlist: ($allowlist | split(",") | map(ascii_downcase | sub("^\\s+";"") | sub("\\s+$";""))),
         oauthUserEmail: $oauthUserEmail
       },
       repo: { nameWithOwner: $repoNwo, headRef: $headRef }
     }' \
    | node "$SCRIPT_DIR/lib/factory-bundle.mjs"
}

# Find the factory PR for an issue (head branch factory/issue-<n>). Prints the
# {number,url,headRef,state} object or "null". Looks at all states so a retry
# can find an existing OPEN PR (or a CLOSED one to reopen-by-push).
find_prior_pr() {
  local issue_num="$1"
  gh pr list --repo JakubAnderwald/drafto --head "factory/issue-$issue_num" \
    --state all --json number,url,headRefName,state --limit 1 2>>"$LOG_FILE" \
    | jq -c '(.[0] // null) | if . == null then null else
        { number: .number, url: .url, headRef: .headRefName, state: .state } end'
}

# Head commit OID of PR <n>, or "" on any failure. Deliberately separate from
# find_prior_pr, whose {number,url,headRef,state} shape is consumed by the
# implement bundle and pinned by factory-bundle tests. Callers treat "" as
# "unknown" and fail closed.
pr_head_oid() {
  gh pr view "$1" --repo JakubAnderwald/drafto --json headRefOid --jq '.headRefOid' 2>>"$LOG_FILE" || echo ""
}

# Head branch of PR <n> when that branch lives in this repo (the one the
# factory pushes to as `origin`), or "" for a PR from a fork or on any failure.
# Unlike the head OID it doesn't change after a push, so reading it before one
# has no lag. Callers treat "" as "unknown" and fail closed.
pr_head_branch() {
  gh pr view "$1" --repo JakubAnderwald/drafto --json headRefName,isCrossRepository \
    --jq 'if .isCrossRepository then "" else .headRefName end' 2>>"$LOG_FILE" || echo ""
}

# implement_queue_order <items-json> — the In Progress items in the order
# --implement should take them: cards already holding a slot first (they never
# need a free one, and only they can free one mid-sweep), then cards with an
# OPEN factory PR, then fresh ones, board order kept within each group. Since
# ADR-0070 an In Test card holds no slot, so a revision returning from In Test
# (or a retry) competes for one with new work; going ahead of fresh cards keeps
# ADR-0068's "finish work before starting more". The PR lookup (one gh call for
# the column) is skipped when no slot is free and no card here holds one, since
# nothing could run. On any failure it prints the items unchanged.
implement_queue_order() {
  local items="$1" slots holders free open_prs="[]" ordered
  slots=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-status \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE") || { printf '%s\n' "$items"; return 0; }
  holders=$(echo "$slots" | jq -c '[.slots[]? | .issueNumber | select(. != null) | tostring]' 2>/dev/null) \
    || { printf '%s\n' "$items"; return 0; }
  free=$(echo "$slots" | jq '[.slots[]? | select(.issueNumber == null)] | length' 2>/dev/null || echo 0)
  if [[ "$free" != "0" ]] \
      || jq -e --argjson h "$holders" 'any(.[]; (.issueNumber | tostring) as $n | $h | index($n))' <<<"$items" >/dev/null 2>&1; then
    if ! open_prs=$(gh pr list --repo JakubAnderwald/drafto --state open \
        --json headRefName --limit 1000 2>>"$LOG_FILE") || [[ -z "$open_prs" ]]; then
      open_prs="[]"
    fi
  fi
  if ! ordered=$(jq -c --argjson prs "$open_prs" --argjson holders "$holders" '
      ($prs | map(.headRefName)) as $heads
      | def num: (.issueNumber | tostring);
        def holds: num as $n | ($holders | any(. == $n));
        def has_pr: ("factory/issue-" + num) as $b | ($heads | any(. == $b));
        map(select(holds)) + map(select((holds | not) and has_pr)) + map(select((holds | not) and (has_pr | not)))
    ' <<<"$items" 2>>"$LOG_FILE") || [[ -z "$ordered" ]]; then
    printf '%s\n' "$items"; return 0
  fi
  printf '%s\n' "$ordered"
}

# pr_behind_main <head-sha> — how many commits main has that <head-sha> doesn't,
# from GitHub's compare API (the endpoint hosted_config_gate uses too). Prints
# the count, or "" when it can't tell. Not mergeStateStatus: GitHub computes
# that in the background and reads UNKNOWN right after main moves, which is when
# --release has just merged something, seconds before --watch reads the PR.
pr_behind_main() {
  local sha="$1" n
  [[ -n "$sha" ]] || return 0
  n=$(gh api "repos/JakubAnderwald/drafto/compare/main...$sha" --jq '.behind_by' 2>>"$LOG_FILE") || n=""
  [[ "$n" =~ ^[0-9]+$ ]] && echo "$n"
  return 0
}

# update_pr_branch <pr> <head-sha> — merge main into PR <pr>'s branch with
# GitHub's update-branch (a merge commit: the factory never force-pushes, so no
# rebase — ADR-0061). expected_head_sha makes GitHub refuse if the branch moved
# since <head-sha> was read, so it can't race a fix push. Returns update-branch's
# status. --method PUT is required: gh switches to POST once -f is given.
update_pr_branch() {
  local pr_num="$1" head_sha="$2"
  local args=(--method PUT "repos/JakubAnderwald/drafto/pulls/$pr_num/update-branch")
  [[ -n "$head_sha" ]] && args+=(-f "expected_head_sha=$head_sha")
  gh api "${args[@]}" >>"$LOG_FILE" 2>&1
}

# update_behind_pr <issue> <pr> <head-sha> <behind-by> <purpose> — bring a PR
# that is <behind-by> commits behind main up to date with update_pr_branch,
# under the FACTORY_MAX_BRANCH_UPDATES budget (ADR-0070). Two callers: the
# --watch behind-main gate before a promotion, and recover_noop_red_ci before it
# re-runs or parks red CI a no-op fix pass left, whose cause may be the stale
# base itself (ADR-0111). <purpose> only words the dry-run log. <reserve>
# (default 0) is how many updates to leave unspent: the no-op path keeps one for
# the update before In Test, so a busy main can't use the whole budget on red CI
# and send the card to In Test behind it. Always returns 0 (callers run under
# `set -e`) and sets BRANCH_UPDATE_RESULT:
#   updated — main is merged in; CI re-runs on the merged head
#   retry   — a dry run, an update from this head already made (GitHub hasn't
#             shown its merge yet), or update-branch didn't apply because the
#             head moved or a conflict is pending: look again next tick
#   skipped — the budget is spent or unreadable, the worktree holds commits the
#             PR lacks, the budget couldn't be recorded, or update-branch failed
#             for another reason: go on as the PR stands
update_behind_pr() {
  local issue_num="$1" pr_num="$2" head_sha="$3" behind_by="$4" purpose="${5:-before In Test}"
  local reserve="${6:-0}" record updates live_head recheck_head recheck_mergeable
  BRANCH_UPDATE_RESULT="skipped"
  # The budget fails closed: if it can't be read, it counts as spent, so a
  # broken state file can't turn into an update (and a CI run) every tick.
  record=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "")
  updates=$(echo "$record" | jq -r '.branchUpdates // "0"' 2>/dev/null || echo "")
  if ! [[ "$updates" =~ ^[0-9]+$ ]]; then
    log "WARNING: couldn't read #$issue_num's branch-update budget; counting it as spent"
    updates="$FACTORY_MAX_BRANCH_UPDATES"
  fi
  # An update from this very head was already accepted. If the live head has
  # moved, the snapshot (PR view or compare) is only lagging behind the merge:
  # wait for it, whatever the budget says, so neither a re-run nor a promotion
  # acts on the head the merge replaced, and no budget is spent on an
  # update-branch GitHub would refuse (expected_head_sha). If the live head is
  # still this one, the merge never landed (GitHub runs it after accepting the
  # request, and can drop it): the budget check below bounds the tries, and a
  # card whose budget is spent goes on as it stands. A live head that can't be
  # read proves neither: with budget left the update is tried again, and
  # expected_head_sha makes GitHub refuse it if the head did move (the
  # refusal waits, below); with the budget spent nothing would check, so the
  # card waits until the head can be read rather than act on a head the merge
  # may have replaced.
  local same_from=0
  if [[ -n "$head_sha" && "$(echo "$record" | jq -r '.branchUpdatedFrom // ""' 2>/dev/null || echo "")" == "$head_sha" ]]; then
    same_from=1
    live_head=$(pr_head_oid "$pr_num")
    if [[ -n "$live_head" && "$live_head" != "$head_sha" ]]; then
      log "Issue #$issue_num: PR #$pr_num was already updated from ${head_sha:0:12}; waiting for GitHub to show the merged head"
      BRANCH_UPDATE_RESULT="retry"
      return 0
    fi
  fi
  if [[ "$((updates + reserve))" -ge "$FACTORY_MAX_BRANCH_UPDATES" ]]; then
    if [[ "$same_from" -eq 1 && -z "$live_head" ]]; then
      log "Issue #$issue_num: PR #$pr_num was updated from ${head_sha:0:12} and its live head can't be read; waiting until it can, rather than act on a head the update may have replaced"
      BRANCH_UPDATE_RESULT="retry"
      return 0
    fi
    if [[ "$reserve" -gt 0 && "$updates" -lt "$FACTORY_MAX_BRANCH_UPDATES" ]]; then
      log "Issue #$issue_num: PR #$pr_num is $behind_by commit(s) behind main, but it has used $updates of $FACTORY_MAX_BRANCH_UPDATES branch update(s) and the rest are kept for the update before In Test; not updating it $purpose"
    else
      log "Issue #$issue_num: PR #$pr_num is $behind_by commit(s) behind main, but its $updates branch update(s) are spent; going on as it stands (--release updates it at merge)"
    fi
    return 0
  fi
  if [[ "$same_from" -eq 1 ]]; then
    if [[ -z "$live_head" ]]; then
      log "Issue #$issue_num: PR #$pr_num was updated from ${head_sha:0:12} before, and its live head can't be read; trying again"
    else
      log "Issue #$issue_num: the update of PR #$pr_num from ${head_sha:0:12} never landed (its head is unchanged); trying again"
    fi
  fi
  if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
    log "DRY-RUN: PR #$pr_num is $behind_by commit(s) behind main; would update the branch $purpose"
    BRANCH_UPDATE_RESULT="retry"
    return 0
  fi
  if ! worktree_within_head "$issue_num" "$head_sha"; then
    # The worktree or the local branch holds commits the PR lacks (a fix
    # whose push never landed?). Updating would diverge origin from them,
    # and every later worktree resume would refuse it. Leave it to the
    # operator.
    log "WARNING: PR #$pr_num is $behind_by commit(s) behind main, but issue #$issue_num's worktree has commits the PR lacks; not updating the branch (going on as it stands)"
    return 0
  fi
  if ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" branchUpdates \
      "$((updates + 1))" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    log "WARNING: couldn't record a branch update for #$issue_num; not updating PR #$pr_num (going on as it stands)"
    return 0
  fi
  # <head-sha> may itself be an earlier update's merge that never converged (a
  # red no-op head is updated again). Carry the coverage onto it first, while
  # branchUpdatedFrom still names the commit it updated; the carry checks that
  # it is GitHub's own merge, so an ordinary fix commit inherits nothing.
  carry_across_branch_update "$issue_num" "$head_sha" || true
  if update_pr_branch "$pr_num" "$head_sha"; then
    # carry_across_branch_update moves the code review and CodeRabbit coverage
    # of <head-sha> onto GitHub's merge commit.
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" branchUpdatedFrom \
      "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    log "Issue #$issue_num: PR #$pr_num was $behind_by commit(s) behind main; updated the branch (CI re-runs on the merged head)"
    BRANCH_UPDATE_RESULT="updated"
    return 0
  fi
  # update-branch refuses when the head moved since <head-sha> was read (a push
  # landed: expected_head_sha), and 422s on a conflict GitHub hasn't flagged
  # yet. Both resolve on a later tick: a fresh read, or the conflict going to
  # the fix loop. Anything else is let through, so a failing API can't hold the
  # card in In Review.
  recheck_head=$(pr_head_oid "$pr_num")
  recheck_mergeable=$(gh pr view "$pr_num" --repo JakubAnderwald/drafto \
    --json mergeable --jq '.mergeable' 2>>"$LOG_FILE" || echo "")
  if [[ "$recheck_head" != "$head_sha" || "$recheck_mergeable" != "MERGEABLE" ]]; then
    log "Issue #$issue_num: update-branch for PR #$pr_num didn't apply (head moved, or mergeable=${recheck_mergeable:-unknown}); rechecking next tick"
    BRANCH_UPDATE_RESULT="retry"
    return 0
  fi
  log "WARNING: update-branch failed for PR #$pr_num ($behind_by commit(s) behind main); going on as it stands (--release updates it at merge)"
  return 0
}

# is_update_branch_merge <sha> <first-parent> — 0 when <sha> is the merge
# commit GitHub's update-branch writes onto <first-parent>: two parents, the
# first one <first-parent>, committed by GitHub itself (web-flow) as "Merge
# branch 'main' into …". The conflict pass and a local merge commit as the
# factory's own user, so they never match. 1 otherwise, or when GitHub can't
# be read.
is_update_branch_merge() {
  local sha="$1" first="$2" commit parents committer subject
  [[ -n "$sha" && -n "$first" ]] || return 1
  commit=$(gh api "repos/JakubAnderwald/drafto/commits/$sha" \
    --jq '{parents: ([.parents[].sha] | join(" ")), committer: (.committer.login // ""), subject: (.commit.message | split("\n")[0])}' \
    2>>"$LOG_FILE") || return 1
  parents=$(echo "$commit" | jq -r '.parents // ""' 2>/dev/null || echo "")
  committer=$(echo "$commit" | jq -r '.committer // ""' 2>/dev/null || echo "")
  subject=$(echo "$commit" | jq -r '.subject // ""' 2>/dev/null || echo "")
  [[ "$parents" =~ ^[0-9a-f]+\ [0-9a-f]+$ && "$parents" == "$first "* ]] || return 1
  [[ "$committer" == "web-flow" && "$subject" == "Merge branch 'main' into "* ]]
}

# carry_across_branch_update <issue> <head-sha> — when <head-sha> is the merge
# commit of an update-branch the behind-main gate asked for (ADR-0070), move the
# head-keyed code review and CodeRabbit coverage from the commit it updated
# (branchUpdatedFrom) onto it. update-branch only ever makes a clean merge of
# main, so the PR's own change is the one already reviewed. Reviewing it again
# would only let main's activity spend fix attempts on fresh nits.
# Matched strictly: the updated commit must be the last one reviewed, and
# <head-sha> must be update-branch's own merge onto it (is_update_branch_merge),
# so a conflict resolution is reviewed as usual, as is any other new head.
# A migration renumber (ADR-0077) carries over the same way: <head-sha> is the
# renumber commit R (renumberTo) or GitHub's merge of main onto it, the commit R
# renamed (renumberFrom), or R itself, was the last one reviewed, and
# migration-renumber.mjs verify proves R changes nothing but the migration
# names. Returns 0 when it carried something over.
carry_across_branch_update() {
  local issue_num="$1" head_sha="$2" state from last_review cr_sha
  local what="code review" r_from r_to r_map how=""
  [[ -n "$head_sha" ]] || return 1
  state=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE") || return 1
  from=$(echo "$state" | jq -r '.branchUpdatedFrom // ""' 2>/dev/null || echo "")
  last_review=$(echo "$state" | jq -r '.lastReviewSha // ""' 2>/dev/null || echo "")
  r_from=$(echo "$state" | jq -r '.renumberFrom // ""' 2>/dev/null || echo "")
  r_to=$(echo "$state" | jq -r '.renumberTo // ""' 2>/dev/null || echo "")
  r_map=$(echo "$state" | jq -r '.renumberMap // ""' 2>/dev/null || echo "")
  if [[ -n "$r_from" && -n "$r_to" && -n "$r_map" && "$head_sha" != "$last_review" ]] \
      && [[ "$last_review" == "$r_from" || "$last_review" == "$r_to" ]]; then
    if [[ "$head_sha" == "$r_to" ]]; then
      how="only renumbers the migrations of"
    elif is_update_branch_merge "$head_sha" "$r_to"; then
      how="only merges main into the migration renumber of"
    fi
    if [[ -n "$how" ]] && ! node "$SCRIPT_DIR/lib/migration-renumber.mjs" verify --root "$REPO_ROOT" \
        --issue "$issue_num" --from "$r_from" --to "$r_to" --map "$r_map" >>"$LOG_FILE" 2>&1; then
      log "WARNING: Issue #$issue_num: migration renumber ${r_to:0:12} failed its check; reviewing ${head_sha:0:12} again"
      return 1
    fi
  fi
  if [[ -n "$how" ]]; then
    from="$last_review"
  else
    [[ -n "$from" && "$from" != "$head_sha" && "$last_review" == "$from" ]] || return 1
    is_update_branch_merge "$head_sha" "$from" || return 1
    how="only merges main into"
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastReviewSha \
    "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || return 1
  cr_sha=$(echo "$state" | jq -r '.crCoverageSha // ""' 2>/dev/null || echo "")
  if [[ "$cr_sha" == "$from" ]] \
      && node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" crCoverageSha \
        "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    what="code review and CodeRabbit coverage"
  fi
  log "Issue #$issue_num: ${head_sha:0:12} $how the reviewed ${from:0:12}; carried its $what over"
  return 0
}

# copy_worktree_env / seed_worktree_node_modules / run_pnpm_install live in
# scripts/lib/beta-build-root.sh (sourced above), shared with nightly-support.sh.

# Free space (whole GiB) on the fuller of the two volumes a run writes to: the
# build volume backing the repo/worktrees, and the internal disk behind $HOME
# (TMPDIR, Claude transcripts, simulators) — ADR-0060 put the factory checkout on
# an external volume, which says nothing about the internal disk. The toolchain
# (DerivedData, Gradle, the Android SDK) lives on the build volume too, so it
# needs no row of its own. POSIX `df -Pk`
# guarantees a single data row in 1024-byte blocks; $4 is available. Prints ""
# when neither path can be measured.
free_disk_gb() {
  df -Pk "$REPO_ROOT" "$HOME" 2>/dev/null \
    | awk 'NR > 1 { gb = int($4 / 1024 / 1024); if (min == "" || gb < min) min = gb } END { print min }'
}

# Pick the slot index (0|1) to use for <issue>: the slot already assigned to it
# (retry/continuation) if any, else the first free slot. Prints "" if both
# slots are taken by other issues.
slot_for_issue() {
  local issue_num="$1"
  local status_all
  status_all=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-status \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo '{"slots":{}}')
  local existing
  existing=$(echo "$status_all" | jq -r --arg i "$issue_num" \
    '.slots | to_entries | map(select(.value.issueNumber == $i)) | (.[0].key // "")')
  if [[ -n "$existing" ]]; then echo "$existing"; return 0; fi
  echo "$status_all" | jq -r \
    '.slots | to_entries | map(select(.value.issueNumber == null)) | (.[0].key // "")'
}

# slot_acquire <slot> <issue> <pid> — record <slot> as <issue>'s, held by
# <pid>. Exit 0 when the slot is now this issue's, 1 to defer the card this
# tick (the reason is logged). factory:slot-acquire exits 0 even when it
# refuses (#466), so its JSON decides. It refuses when the slot's recorded pid
# is alive. factory-agent-loop.sh runs the modes one after another under one
# mutex, so a live pid means a mode run by hand alongside it, a pid reused
# since, or a detached implement run (ADR-0085). A refusal defers the card
# when the slot is another issue's, or when it's this issue's and the pid is
# still working on it: a detached implement run (`implement-lane.mjs
# _supervise`) or another factory-agent.sh process. Any other pid is stale
# for this slot (reused, or this process), so the slot is taken back with
# --force true. That is what the refusal-blind callers used to get.
slot_acquire() {
  local slot="$1" issue="$2" pid="$3" out fields ok reason holder holder_pid holder_cmd
  if ! out=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-acquire "$slot" "$issue" "$pid" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: slot-acquire $slot for #$issue failed; deferring"
    return 1
  fi
  printf '%s\n' "$out" >>"$LOG_FILE"
  # One parse; the unit separator keeps empty fields apart (a tab would not).
  fields=$(jq -r '[(.ok == true), (.reason // ""), (.occupiedBy.issueNumber // ""), (.occupiedBy.pid // "")]
    | map(tostring) | join("\u001f")' <<<"$out" 2>/dev/null) || fields=""
  IFS=$'\x1f' read -r ok reason holder holder_pid <<<"$fields" || true
  [[ "$ok" == "true" ]] && return 0
  if [[ "$reason" != "slot-occupied" || -z "$holder" ]]; then
    log "WARNING: slot-acquire $slot for #$issue was refused (unreadable answer); deferring"
    return 1
  fi
  if [[ "$holder" != "$issue" ]]; then
    log "Issue #$issue: slot $slot is held by #$holder (pid ${holder_pid:-none}); deferring to a later tick"
    return 1
  fi
  holder_cmd=""
  if [[ "$holder_pid" =~ ^[0-9]+$ && "$holder_pid" != "$$" ]]; then
    holder_cmd=$(ps -o command= -p "$holder_pid" 2>/dev/null || true)
  fi
  if [[ "$holder_cmd" == *"implement-lane.mjs _supervise"* ]]; then
    log "Issue #$issue: slot $slot is held by its own running implement (pid $holder_pid); deferring to a later tick"
    return 1
  fi
  if [[ "$holder_cmd" == *"factory-agent.sh"* ]]; then
    log "Issue #$issue: slot $slot is held by another running factory-agent.sh for this issue (pid $holder_pid); deferring to a later tick"
    return 1
  fi
  log "Issue #$issue: slot $slot is recorded for this issue (pid ${holder_pid:-none}), which isn't working on it; taking it over"
  if ! out=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-acquire "$slot" "$issue" "$pid" --force true \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: slot-acquire --force $slot for #$issue failed; deferring"
    return 1
  fi
  printf '%s\n' "$out" >>"$LOG_FILE"
  if [[ "$(jq -r '.ok == true' <<<"$out" 2>/dev/null || echo false)" != "true" ]]; then
    log "WARNING: slot-acquire --force $slot for #$issue was refused; deferring"
    return 1
  fi
  return 0
}

# Parity / phase post-check on a PR's changed files. Args:
#   $1 affected-platforms CSV (e.g. "web,mobile")
#   $2 parity override ("web-only"|"mobile-only"|"desktop-only"|"")
#   $3 newline-separated changed file paths (gh pr diff --name-only)
# Prints a violation reason, or "" when the diff satisfies the mandate.
parity_violation() {
  local platforms_csv="$1"
  local override="$2"
  local diff_files="$3"
  # Phase B hard rule: web only. Any mobile/desktop file is a violation,
  # regardless of what platforms the spec claimed.
  if [[ "$PHASE" == "B" ]] && echo "$diff_files" | grep -qE '^apps/(mobile|desktop)/'; then
    echo "Phase B is web-only but the PR changes files under apps/mobile or apps/desktop"
    return 0
  fi
  # parity:infra-only authorises a change that touches NO app runtime (factory
  # internals under scripts/, docs, CI). App code under apps/** OR the shared
  # package packages/shared/** (compiled into every platform) means the label is
  # wrong — block so non-infra work can't masquerade as infra-only.
  if [[ "$override" == "infra-only" ]]; then
    if echo "$diff_files" | grep -qE '^(apps/|packages/shared/)'; then
      echo "parity:infra-only but the PR changes app code (apps/ or packages/shared/)"
      return 0
    fi
    echo ""; return 0
  fi
  # A parity:*-only override authorises a single-platform PR — skip the
  # cross-platform mandate entirely.
  if [[ -n "$override" ]]; then echo ""; return 0; fi
  # No platform claims to check (e.g. the --release call site passes "" to
  # exercise only the phase-scope guard above) — nothing to enforce. Returning
  # here also avoids expanding an empty array below, which trips
  # `set -u` ("unbound variable") on bash 3.2 (the Mac mini's /bin/bash).
  if [[ -z "$platforms_csv" ]]; then echo ""; return 0; fi
  local plat
  IFS=',' read -ra _plats <<< "$platforms_csv"
  for plat in "${_plats[@]}"; do
    [[ -z "$plat" ]] && continue
    case "$plat" in
      web)
        echo "$diff_files" | grep -qE '^apps/web/' \
          || { echo "claimed platform 'web' has no apps/web changes"; return 0; } ;;
      mobile)
        echo "$diff_files" | grep -qE '^apps/mobile/' \
          || { echo "claimed platform 'mobile' has no apps/mobile changes"; return 0; } ;;
      desktop)
        echo "$diff_files" | grep -qE '^apps/desktop/' \
          || { echo "claimed platform 'desktop' has no apps/desktop changes"; return 0; } ;;
    esac
  done
  echo ""
}

# Migration gate (hard stop) for the Approved → Released merge. A PR that touches
# supabase/migrations/** may only be merged once the `migration-approved` label
# is on it. Args:
#   $1 newline-separated changed file paths (from gh pr view --json files)
#   $2 PR labels CSV
# Prints a violation reason, or "" when the gate passes. Enforces the CLAUDE.md /
# ADR-0026 migration mandate: a supabase/migrations/** change may only merge once
# the migration-approved label is on the PR. (This is the label gate — distinct
# from check-migration-safety.sh, which scans migration SQL for destructive
# statements; the two are unrelated checks.)
migration_violation() {
  local diff_files="$1"
  local pr_labels_csv="$2"
  if echo "$diff_files" | grep -qE '^supabase/migrations/'; then
    if [[ ",$pr_labels_csv," != *",migration-approved,"* ]]; then
      echo "PR touches supabase/migrations/** without the migration-approved label"
      return 0
    fi
  fi
  echo ""
}

# ── Migration approval tied to the SQL (ADR-0078) ───────────────────────────
# The migration-approved label vouches for one version of the PR's migration
# SQL: the one it was first seen with. scripts/lib/migration-approval.mjs hashes
# every file the PR touches under supabase/migrations with the PR's own version
# numbers left out (their order kept), so the factory's mechanical renumber
# (ADR-0077) keeps the label and any other edit voids it. migrationApprovedVouched
# holds `<PR>:<head sha>:<hash>`; a value for another PR, or one that isn't that
# shape, counts as nothing recorded.
#   - label present, the recorded head is this head: nothing to do (no fetch);
#   - label present, nothing recorded: record this head and its hash;
#   - label present, the same hash at a new head: record the new head;
#   - label present, another hash: make sure the void comment is on the issue
#     (drafto-factory-migration-approval-void:<hash>), then remove the label,
#     then forget the record. Each step waits for the one before it to work, so
#     a failure keeps the label (and the record) for the next tick to retry;
#   - label absent, something recorded: forget it.
# Called in every column the factory processes with the PR (In Review, Testing,
# In Test, Approved, and In Progress before a revision run), so the label covers
# at most one tick of pushes nobody reviewed. It never voids on an error: when
# the state, the diff or the hash can't be read, nothing changes this tick.
# Respects DRY_RUN (logs only).
# Args: $1 issue  $2 PR  $3 head SHA  $4 PR labels CSV
#       $5 the PR's changed files (gh pr diff --name-only), when the caller has
#          them. Without $5 they are fetched here, and only when needed: the
#          label is on and the head isn't the one recorded.
# Sets MIGRATION_APPROVAL_LABELS to the labels the caller goes on with: $4, less
# migration-approved when this call voided it (whether or not the removal has
# worked yet, and under DRY_RUN too). Returns 0.
migration_approval_vouch() {
  local issue_num="$1" pr_num="$2" head_sha="$3" pr_labels="$4"
  local have_files=0 diff_files="" state raw v_hash="" v_head="" out sql_hash files marker rc
  if [[ $# -ge 5 ]]; then have_files=1; diff_files="$5"; fi
  MIGRATION_APPROVAL_LABELS="$pr_labels"
  # A here-string, not a pipe: under pipefail, grep -q closing the pipe early
  # would fail the printf and skip the check.
  if [[ "$have_files" -eq 1 ]] && ! grep -qE '^supabase/migrations/' <<<"$diff_files"; then
    return 0
  fi
  if ! state=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE") \
      || ! raw=$(jq -r '.migrationApprovedVouched // ""' <<<"$state" 2>>"$LOG_FILE"); then
    log "WARNING: migration approval: couldn't read #$issue_num's state; leaving PR #$pr_num's labels as they are this tick"
    return 0
  fi
  if [[ ",$pr_labels," != *",migration-approved,"* ]]; then
    [[ -n "$raw" ]] || return 0
    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: would forget the migration SQL hash #$issue_num's migration-approved vouched for"
      return 0
    fi
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" migrationApprovedVouched "" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    return 0
  fi
  if [[ "$raw" =~ ^([0-9]+):([0-9a-f]{7,40}):([0-9a-f]{16})$ ]]; then
    if [[ "${BASH_REMATCH[1]}" == "$pr_num" ]]; then
      v_head="${BASH_REMATCH[2]}"
      v_hash="${BASH_REMATCH[3]}"
    else
      log "Issue #$issue_num: the recorded migration approval is for PR #${BASH_REMATCH[1]}, not PR #$pr_num; vouching afresh"
    fi
  elif [[ -n "$raw" ]]; then
    log "WARNING: migration approval: #$issue_num's migrationApprovedVouched isn't <PR>:<head sha>:<hash>; treating it as nothing recorded"
  fi
  if [[ -z "$head_sha" ]]; then
    log "WARNING: migration approval: no head SHA for PR #$pr_num; leaving migration-approved as it is this tick"
    return 0
  fi
  # The head the record was made at: the SQL can't have changed since.
  [[ -n "$v_hash" && "$v_head" == "$head_sha" ]] && return 0
  if [[ "$have_files" -eq 0 ]]; then
    if ! diff_files=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
      log "WARNING: migration approval: gh pr diff #$pr_num failed (transient?); leaving migration-approved as it is this tick"
      return 0
    fi
    grep -qE '^supabase/migrations/' <<<"$diff_files" || return 0
  fi
  if ! out=$(node "$SCRIPT_DIR/lib/migration-approval.mjs" hash --root "$REPO_ROOT" \
      --pr "$pr_num" --head "$head_sha" 2>>"$LOG_FILE") \
      || ! sql_hash=$(jq -r '.hash // ""' <<<"$out" 2>>"$LOG_FILE") \
      || ! [[ "$sql_hash" =~ ^[0-9a-f]{16}$ ]]; then
    log "WARNING: migration approval: couldn't hash PR #$pr_num's migrations at ${head_sha:0:12} (see the log); leaving migration-approved as it is this tick"
    return 0
  fi
  if [[ -z "$v_hash" || "$v_hash" == "$sql_hash" ]]; then
    if [[ -z "$v_hash" ]]; then
      log "Issue #$issue_num: migration-approved on PR #$pr_num covers its migration SQL as of ${head_sha:0:12} ($sql_hash)"
    fi
    if [[ "$DRY_RUN" -eq 0 ]] && ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
        migrationApprovedVouched "$pr_num:$head_sha:$sql_hash" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
      log "WARNING: couldn't record #$issue_num's migration SQL hash; retrying next tick"
    fi
    return 0
  fi

  MIGRATION_APPROVAL_LABELS=$(tr ',' '\n' <<<"$pr_labels" | grep -vxF migration-approved | paste -sd, - || true)
  log "Issue #$issue_num: PR #$pr_num's migration SQL changed since migration-approved was added ($v_hash -> $sql_hash at ${head_sha:0:12}); removing the label"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would comment on #$issue_num and remove migration-approved from PR #$pr_num"
    return 0
  fi
  # The comment first, so the label never comes off without the operator being
  # told why. A comment check that couldn't read the comments is not "absent".
  marker="drafto-factory-migration-approval-void:$sql_hash"
  rc=0
  issue_marker_check "$issue_num" "$marker" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    log "WARNING: couldn't read #$issue_num's comments; keeping migration-approved on PR #$pr_num until the void comment can be checked (next tick)"
    return 0
  fi
  if [[ "$rc" -ne 0 ]]; then
    files=$(jq -r '(.files // []) | map("`" + . + "`") | join(", ")' <<<"$out" 2>/dev/null || echo "")
    if ! gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "🏭 **Migration approval withdrawn — the SQL changed.**

PR #$pr_num's migration SQL changed after \`migration-approved\` was added, so the factory \
is removing the label. The PR's migration files at \`${head_sha:0:12}\`: ${files:-none}. Review \
them and add \`migration-approved\` again. The factory won't merge the PR until the label is back.

A renumber by the factory (ADR-0077) doesn't remove the label: it covers the SQL with the \
PR's own version numbers left out (ADR-0078).

<!-- $marker -->" >>"$LOG_FILE" 2>&1; then
      log "WARNING: couldn't comment on #$issue_num about the voided migration approval; keeping migration-approved on PR #$pr_num until it is posted (next tick)"
      return 0
    fi
  fi
  # Forget the record only once the label is really gone: keeping it makes the
  # next tick see the mismatch again and retry the removal.
  if ! gh pr edit "$pr_num" --repo JakubAnderwald/drafto --remove-label migration-approved >>"$LOG_FILE" 2>&1; then
    log "WARNING: couldn't remove migration-approved from PR #$pr_num; retrying next tick"
    return 0
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" migrationApprovedVouched "" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  return 0
}

# migration_approval_vouch_view <issue> <PR> <view JSON> — migration_approval_vouch
# for a caller that holds a `gh pr view --json state,headRefOid,labels` snapshot
# but not the PR's changed files (fetched by the vouch only when it needs them).
# A PR that isn't open is skipped, and so is a view without labels (a failed or
# partial read), rather than reading as a removed label. Returns 0: the caller's
# flow never depends on it.
migration_approval_vouch_view() {
  local view="$3" labels
  [[ "$(jq -r '.state // ""' <<<"$view" 2>/dev/null || true)" == "OPEN" ]] || return 0
  labels=$(jq -er '.labels | map(.name) | join(",")' <<<"$view" 2>/dev/null) || return 0
  migration_approval_vouch "$1" "$2" "$(jq -r '.headRefOid // ""' <<<"$view" 2>/dev/null || true)" \
    "$labels" || true
  return 0
}

# ── Migration renumber gate (ADR-0077) ──────────────────────────────────────
# Two factory PRs written the same day share a migration version (#802 and #829
# both added 20261111000001), and a PR open while main gains a newer migration
# goes stale. Once main moves, CI goes red on the PR. Instead of an LLM fix pass,
# a re-review and a second Approved drag, this gate renames the PR's migrations
# itself: scripts/lib/migration-renumber.mjs builds commit R on the PR head
# (only the file names and the references the PR added to them change, which
# its verify proves), pushes it without force, and once GitHub shows R as the
# PR head, update_pr_branch adds GitHub's own merge of main (M). CI's
# cancel-in-progress drops R's run, so this costs one CI run. The card keeps
# its review (carry_across_branch_update) and, in Approved, its approval. A
# plan that needs a person (a version that isn't 14 digits, a renamed main
# migration, SQL that touches an object main's newer migrations also touch, a
# bare version that could mean another migration) renames nothing and gets a
# comment, once per head. Renumbers count toward
# FACTORY_MAX_MIGRATION_RENUMBERS (migrationRenumbers); past it, the same. In
# both, the callers go on as before, so the watch prompt's "Migration order"
# recipe renumbers the card and a person checks it: holding it instead would
# park it for good. Never spends attempts, branchUpdates or ciRerun.
# Args: $1 issue  $2 PR  $3 head SHA  $4 where (the column, for the comment)
#       $5 the PR's changed files, when the caller has them (gh pr diff
#          --name-only, which has no file cap; never gh pr view --json files)
#       $6 "claimed" from implement_migration_claim_check only (ADR-0079): also
#          move this PR's migrations off versions an open PR with a lower number
#          already adds (--move-off-claimed). --watch and --release never pass
#          it, or the older PR would move too. In this mode manual only logs:
#          its comment describes the red-CI fallback, and nothing is red yet;
#          the merge-time gate catches the clash once the other PR merges. Nor
#          does it read or spend migrationRenumbers: the post-check runs once
#          per implement run, which bounds it, and the merge-time budget stays
#          whole.
#       $7 claimed mode only: the open PRs' claims as JSON (the implement
#          bundle's), handed to precheck as --claimed-json so it doesn't sweep
#          them again; empty sweeps.
#       $8 claimed mode only: the PR head before the implement run, or "all"
#          for a brand-new PR (--new-since): a migration the run added also
#          moves off a version ANY open PR adds.
# Returns 0 when there is nothing to renumber, 1 otherwise, and
# MIGRATION_RENUMBER_RESULT says which: clean | renumbered | manual | capped |
# error. Callers hold the card only on renumbered (CI runs on the new head), and
# --release also on error (a lookup or the helper failed; retried next tick),
# a few ticks per head at most (migration_renumber_error_hold). manual and
# capped go on as before, to the fix loop's recipe.
migration_renumber_gate() {
  local issue_num="$1" pr_num="$2" head_sha="$3" where="$4" diff_files="${5:-}" mode="${6:-}"
  local given_claims="${7:-}" new_since="${8:-}"
  local out status reason map_json map_text to count comment marker seen try
  local claimed_args=() move_args=() pre_args=()
  if [[ "$mode" == "claimed" ]]; then
    move_args=(--move-off-claimed 1)
    if [[ -n "$new_since" ]]; then
      move_args+=(--new-since "$new_since")
    fi
    if [[ -n "$given_claims" ]]; then
      pre_args=(--claimed-json "$given_claims")
    fi
  fi
  MIGRATION_RENUMBER_RESULT="error"
  if [[ -z "$diff_files" ]] \
      && ! diff_files=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
    log "WARNING: migration renumber gate: gh pr diff #$pr_num failed (transient?)"
    return 1
  fi
  # A here-string, not a pipe: under pipefail, grep -q closing the pipe early
  # would fail the printf and skip the gate.
  if ! grep -qE '^supabase/migrations/[^/]+\.sql$' <<<"$diff_files"; then
    MIGRATION_RENUMBER_RESULT="clean"
    return 0
  fi
  if [[ -z "$head_sha" ]]; then
    log "WARNING: migration renumber gate: no head SHA for PR #$pr_num (transient?)"
    return 1
  fi
  if ! out=$(node "$SCRIPT_DIR/lib/migration-renumber.mjs" precheck --root "$REPO_ROOT" \
      --pr "$pr_num" --head "$head_sha" --where "$where" \
      ${pre_args[@]+"${pre_args[@]}"} ${move_args[@]+"${move_args[@]}"} 2>>"$LOG_FILE"); then
    log "WARNING: migration renumber precheck failed for PR #$pr_num at ${head_sha:0:12} (see the log)"
    return 1
  fi
  status=$(jq -r '.status // ""' <<<"$out" 2>/dev/null || echo "")
  reason=$(jq -r '.reason // ""' <<<"$out" 2>/dev/null || echo "")
  case "$status" in
    clean)
      MIGRATION_RENUMBER_RESULT="clean"
      return 0
      ;;
    fixable) ;;
    manual)
      MIGRATION_RENUMBER_RESULT="manual"
      log "Issue #$issue_num: PR #$pr_num's migrations need a person to renumber them: $reason"
      marker="drafto-factory-migration-renumber-manual:${head_sha:0:12}"
      comment=$(jq -r '.comment // ""' <<<"$out" 2>/dev/null || echo "")
      if [[ "$mode" != "claimed" && "$DRY_RUN" -eq 0 && -n "$comment" ]] \
          && ! issue_has_marker "$issue_num" "$marker"; then
        gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "$comment

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
      fi
      return 1
      ;;
    *)
      log "WARNING: migration renumber precheck for PR #$pr_num said '${status:-nothing}' (${reason:-no detail})"
      return 1
      ;;
  esac
  map_text=$(jq -r '.map | to_entries | map(.key + " -> " + .value) | join(", ")' <<<"$out" 2>/dev/null || echo "")
  # apply plans again. Handing it the versions precheck found other open PRs
  # using saves a second sweep of them (one gh call per open PR).
  if jq -e '.claimed | type == "array"' <<<"$out" >/dev/null 2>&1; then
    claimed_args=(--claimed-json "$(jq -c '.claimed // []' <<<"$out")")
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would renumber PR #$pr_num's migrations ($map_text) and update the branch"
    MIGRATION_RENUMBER_RESULT="renumbered"
    return 1
  fi
  # The budget fails closed: unreadable counts as spent. The implement
  # post-check (claimed mode) neither reads nor spends it: it runs once per
  # implement run, and the merge-time renumbers keep the whole budget.
  count=""
  if [[ "$mode" != "claimed" ]]; then
    count=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.migrationRenumbers // "0"' 2>/dev/null || echo "")
    if ! [[ "$count" =~ ^[0-9]+$ ]]; then
      log "WARNING: couldn't read #$issue_num's migration renumber count; counting it as spent"
      count="$FACTORY_MAX_MIGRATION_RENUMBERS"
    fi
  fi
  if [[ "$mode" != "claimed" && "$count" -ge "$FACTORY_MAX_MIGRATION_RENUMBERS" ]]; then
    MIGRATION_RENUMBER_RESULT="capped"
    log "Issue #$issue_num: PR #$pr_num needs another migration renumber ($map_text), but $count of $FACTORY_MAX_MIGRATION_RENUMBERS are spent; leaving it to the fix loop"
    marker="drafto-factory-migration-renumber-cap:${head_sha:0:12}"
    if ! issue_has_marker "$issue_num" "$marker"; then
      gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "🏭 **PR #$pr_num's migrations fell behind \`main\` again.**

The factory has renumbered them $count time(s), its limit (\`FACTORY_MAX_MIGRATION_RENUMBERS\`), \
and would now rename: $map_text. It doesn't, so the fix loop renumbers them instead, as before \
ADR-0077: once CI is red for migration order, its pass in **In Review** renames them, and from \
**Approved** the card goes back to In Review and needs your approval again. To let the factory \
renumber mechanically once more, reset the count with \
\`node scripts/lib/state-cli.mjs factory:set-issue-field $issue_num migrationRenumbers \"\"\`.

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
    fi
    return 1
  fi
  # A worktree or kept branch with commits the PR lacks would diverge from R.
  if ! worktree_within_head "$issue_num" "$head_sha"; then
    log "WARNING: issue #$issue_num's worktree has commits PR #$pr_num lacks; not renumbering its migrations"
    return 1
  fi
  if [[ "$mode" != "claimed" ]] \
      && ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" migrationRenumbers \
      "$((count + 1))" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    log "WARNING: couldn't record a migration renumber for #$issue_num; not renumbering"
    return 1
  fi
  status=""
  if out=$(node "$SCRIPT_DIR/lib/migration-renumber.mjs" apply --root "$REPO_ROOT" \
      --issue "$issue_num" --pr "$pr_num" --head "$head_sha" --where "$where" \
      ${claimed_args[@]+"${claimed_args[@]}"} ${move_args[@]+"${move_args[@]}"} 2>>"$LOG_FILE"); then
    status=$(jq -r '.status // ""' <<<"$out" 2>/dev/null || echo "")
    reason=$(jq -r '.reason // ""' <<<"$out" 2>/dev/null || echo "")
  fi
  if [[ "$status" != "pushed" ]]; then
    # Nothing reached the PR: give the renumber back.
    if [[ "$mode" != "claimed" ]]; then
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" migrationRenumbers \
        "$count" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    fi
    case "$status" in
      clean)
        MIGRATION_RENUMBER_RESULT="clean"
        return 0
        ;;
      manual)
        MIGRATION_RENUMBER_RESULT="manual"
        log "Issue #$issue_num: PR #$pr_num's migrations need a person to renumber them: $reason"
        marker="drafto-factory-migration-renumber-manual:${head_sha:0:12}"
        comment=$(jq -r '.comment // ""' <<<"$out" 2>/dev/null || echo "")
        if [[ "$mode" != "claimed" && -n "$comment" ]] && ! issue_has_marker "$issue_num" "$marker"; then
          gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "$comment

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
        fi
        ;;
      *)
        log "WARNING: migration renumber of PR #$pr_num didn't land (${status:-failed}: ${reason:-see the log}); retrying next tick"
        ;;
    esac
    return 1
  fi
  to=$(jq -r '.to // ""' <<<"$out" 2>/dev/null || echo "")
  map_json=$(jq -c '.map // {}' <<<"$out" 2>/dev/null || echo "{}")
  MIGRATION_RENUMBER_RESULT="renumbered"
  # Recorded before the update, so carry_across_branch_update can match R, or
  # the merge onto it, whichever --watch sees first.
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" renumberFrom \
    "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" renumberTo \
    "$to" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" renumberMap \
    "$map_json" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  # GitHub moves the PR's head to R a moment after the push, and until then it
  # refuses an update-branch that expects R. Wait for it: up to 5 reads, 2s
  # apart.
  seen=""
  for try in 1 2 3 4 5; do
    seen=$(pr_head_oid "$pr_num")
    if [[ "$seen" == "$to" ]]; then break; fi
    if [[ "$try" -lt 5 ]]; then sleep 2; fi
  done
  if [[ "$seen" != "$to" ]]; then
    # The head is R either way; a later tick updates the branch.
    log "Issue #$issue_num: renumbered PR #$pr_num's migrations ($map_text) in ${to:0:12}; GitHub doesn't show it as the PR head yet, so a later tick updates the branch"
  elif update_pr_branch "$pr_num" "$to"; then
    log "Issue #$issue_num: renumbered PR #$pr_num's migrations ($map_text) in ${to:0:12} and updated the branch; CI runs on the merged head"
  else
    # Not behind (only the PR's own versions clashed), or a conflict: the head
    # is R either way, and a later tick takes it from there.
    log "Issue #$issue_num: renumbered PR #$pr_num's migrations ($map_text) in ${to:0:12}; update-branch didn't apply"
  fi
  marker="drafto-factory-migration-renumber:${to:0:12}"
  comment=$(jq -r '.comment // ""' <<<"$out" 2>/dev/null || echo "")
  if [[ -n "$comment" ]] && ! issue_has_marker "$issue_num" "$marker"; then
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "$comment

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
  fi
  return 1
}

# migration_renumber_error_hold <issue> <pr> <head-sha> — whether --release
# holds an Approved card this tick after migration_renumber_gate errored. An
# error holds it, so a lookup blip can't cost a second Approved drag, but a gate
# that errors every tick (a broken helper, a PR it can't read) must not park the
# card for good. renumberErrors counts the holds per head ("<head sha>:<count>";
# another head starts fresh). Under FACTORY_MAX_MIGRATION_RENUMBER_ERRORS it
# holds (returns 0). Once the count reaches it, it comments once per head and
# returns 1, and the card goes on to the CI gate as before ADR-0077. A count it
# can't read or record goes on too.
migration_renumber_error_hold() {
  local issue_num="$1" pr_num="$2" head_sha="$3" raw count=0 marker
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: migration renumber gate errored for PR #$pr_num; would count it (at most $FACTORY_MAX_MIGRATION_RENUMBER_ERRORS holds per head) and hold this tick"
    return 0
  fi
  if ! raw=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: couldn't read #$issue_num's migration renumber errors; not holding PR #$pr_num for one"
    return 1
  fi
  raw=$(jq -r '.renumberErrors // ""' <<<"$raw" 2>/dev/null || echo "")
  if [[ -n "$head_sha" && "$raw" == "$head_sha:"* && "${raw#"$head_sha:"}" =~ ^[0-9]+$ ]]; then
    count="${raw#"$head_sha:"}"
  fi
  count=$((count + 1))
  if ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" renumberErrors \
      "$head_sha:$count" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    log "WARNING: couldn't record a migration renumber error for #$issue_num; not holding PR #$pr_num for it"
    return 1
  fi
  if [[ "$count" -lt "$FACTORY_MAX_MIGRATION_RENUMBER_ERRORS" ]]; then
    log "Issue #$issue_num: migration renumber gate errored on PR #$pr_num ($count of $FACTORY_MAX_MIGRATION_RENUMBER_ERRORS for ${head_sha:0:12}); holding in Approved, retrying next tick"
    return 0
  fi
  log "WARNING: Issue #$issue_num: migration renumber gate errored $count time(s) on PR #$pr_num at ${head_sha:0:12}; going on to the CI gate"
  marker="drafto-factory-migration-renumber-error:${head_sha:0:12}"
  if ! issue_has_marker "$issue_num" "$marker"; then
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "🏭 **Couldn't check PR #$pr_num's migration order.**

The factory tried $count time(s) to check whether this PR's migrations still sort after \
\`main\`'s, on \`${head_sha:0:12}\`, and couldn't. So the card goes on as before ADR-0077: if CI \
goes red for migration order, the card goes back to **In Review** for the fix loop and needs your \
approval again. The factory log says what failed.

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
  fi
  return 1
}

# Hosted-config gate (ADR-0065). A PR that changes supabase/config.toml may need
# settings that live only in the hosted projects' dashboards, chiefly Redirect
# URL allowlist entries. Until dev and prod have them, a pre-merge beta (which
# runs against prod) or a merge ships a build whose auth redirects fall back to
# the Site URL: #685 / PR #778. scripts/lib/hosted-config.mjs probes each added
# Redirect URL on both projects (no credentials needed) and requires the
# hosted-config-applied PR label for anything it can't probe.
# Args: $1 issue  $2 PR  $3 head SHA  $4 newline-separated changed files
#       $5 PR labels CSV  $6 where it holds: "In Review" | "Approved" | "beta"
# Returns 0 to let the caller go on, 1 to hold this tick. It holds whenever it
# can't decide: failing open is what shipped the #778 betas. Logs only through
# logerr, because intest_dispatch_betas's stdout is its JSON result.
hosted_config_gate() {
  local issue_num="$1" pr_num="$2" sha="$3" diff_files="$4" pr_labels="$5" where="$6"
  local tmp out rc=0 marker body base_sha head_hash vouched slug
  # Why it held, for a caller that cares: "hold" when the check ran and the
  # hosted projects need the operator (exit 3), "unverified" when the check
  # failed to run; "" when it passed or held for a transient error.
  HOSTED_CONFIG_HELD=""
  # A here-string, not a pipe: under pipefail, `grep -q` closing a long pipe
  # early fails the printf with SIGPIPE, which would skip the gate.
  grep -qxF 'supabase/config.toml' <<<"$diff_files" || return 0

  if [[ -z "$sha" ]]; then
    logerr "WARNING: hosted-config gate: no head SHA for PR #$pr_num; holding #$issue_num this tick"
    return 1
  fi
  # The base is where the branch left main. main's tip would count everything
  # main gained since as this PR's change (or as its revert).
  if ! base_sha=$(gh api "repos/JakubAnderwald/drafto/compare/main...$sha" \
      --jq '.merge_base_commit.sha' 2>>"$LOG_FILE") || [[ -z "$base_sha" ]]; then
    logerr "WARNING: hosted-config gate: no merge base for PR #$pr_num at ${sha:0:12} (transient?); holding #$issue_num this tick"
    return 1
  fi
  if ! tmp=$(mktemp -d 2>>"$LOG_FILE"); then
    logerr "WARNING: hosted-config gate: mktemp failed; holding #$issue_num this tick"
    return 1
  fi
  if ! hosted_config_fetch "$base_sha" "$tmp/base" || ! hosted_config_fetch "$sha" "$tmp/head"; then
    rm -rf "$tmp"
    logerr "WARNING: hosted-config gate: couldn't fetch supabase/config.toml for PR #$pr_num (transient?); holding #$issue_num this tick"
    return 1
  fi

  # The label vouches for one version of config.toml: the one it was first seen
  # with. A later commit that changes the file again voids it, so the operator
  # is asked again instead of an unapplied change riding on an old label.
  head_hash=$(shasum -a 256 "$tmp/head" 2>/dev/null | cut -c1-16)
  vouched=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.hostedConfigVouched // ""' 2>/dev/null || echo "")
  if [[ ",$pr_labels," == *",hosted-config-applied,"* ]]; then
    if [[ -z "$vouched" ]]; then
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" hostedConfigVouched "$head_hash" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    elif [[ "$vouched" != "$head_hash" ]]; then
      logerr "Issue #$issue_num: config.toml changed since hosted-config-applied was added; removing the label from PR #$pr_num"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        # Forget the vouched hash only once the label is really gone: keeping it
        # makes the next tick see the mismatch again and retry the removal.
        if gh pr edit "$pr_num" --repo JakubAnderwald/drafto --remove-label hosted-config-applied >>"$LOG_FILE" 2>&1; then
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" hostedConfigVouched "" \
            --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        else
          logerr "WARNING: couldn't remove hosted-config-applied from PR #$pr_num; retrying next tick"
        fi
      fi
      pr_labels=$(tr ',' '\n' <<<"$pr_labels" | grep -vxF hosted-config-applied | paste -sd, - || true)
    fi
  elif [[ -n "$vouched" ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" hostedConfigVouched "" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi

  out=$(node "$SCRIPT_DIR/lib/hosted-config.mjs" check --base-file "$tmp/base" --head-file "$tmp/head" \
    --labels "$pr_labels" --pr "$pr_num" --where "$where" 2>>"$LOG_FILE") || rc=$?
  rm -rf "$tmp"

  case "$rc" in
    0)
      logerr "Issue #$issue_num: hosted-config gate passed for PR #$pr_num at ${sha:0:12} ($where)"
      return 0
      ;;
    3) marker="hold" ;;
    *) marker="unverified" ;;
  esac
  HOSTED_CONFIG_HELD="$marker"
  # One comment per column and head SHA: a card held again in Approved, after
  # passing In Review on the same commit, still says why.
  slug=$(tr '[:upper:] ' '[:lower:]-' <<<"$where")
  marker="drafto-factory-hosted-config-$marker:$slug:${sha:0:12}"
  body=$(printf '%s' "$out" | jq -r '.comment // ""' 2>/dev/null || echo "")
  if [[ -z "$body" ]]; then
    body="🏭 **Hold — couldn't verify the hosted Supabase config.**

PR #$pr_num changes \`supabase/config.toml\`, and the check failed to run (exit $rc). \
The factory retries every cycle. If this persists, run \`pnpm hosted-config:check\` \
on the Mac mini (ADR-0065)."
  fi
  logerr "Issue #$issue_num: hosted-config gate held PR #$pr_num at ${sha:0:12} ($marker)"
  if [[ "$DRY_RUN" -eq 0 ]] && ! issue_has_marker "$issue_num" "$marker"; then
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body "$body

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
  fi
  return 1
}

# supabase/config.toml at <ref>, written to <file>. A ref without the file (a
# PR that deletes it) yields an empty file; any other failure returns 1.
hosted_config_fetch() {
  local ref="$1" file="$2" err
  err=$(gh api "repos/JakubAnderwald/drafto/contents/supabase/config.toml?ref=$ref" \
    -H "Accept: application/vnd.github.raw" 2>&1 >"$file") && return 0
  printf '%s\n' "$err" >>"$LOG_FILE"
  # A ref GitHub can't resolve yet (a SHA pushed a moment ago) is a 404 too, but
  # says nothing about the file: read as "deleted", it would skip every probe.
  if [[ "$err" == *"HTTP 404"* && "$err" != *"No commit found"* ]]; then
    : >"$file"
    return 0
  fi
  return 1
}

# hosted_config_gate for a caller that has only the PR: fetches the changed
# files and labels itself. intest_dispatch_betas uses it, because every beta
# dispatch goes through there, whichever path led to it.
# Args: $1 issue  $2 PR  $3 head SHA  $4 where (see hosted_config_gate)
hosted_config_gate_pr() {
  local issue_num="$1" pr_num="$2" sha="$3" where="$4" diff_files labels
  if ! diff_files=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
    logerr "WARNING: hosted-config gate: gh pr diff #$pr_num failed (transient?); holding #$issue_num this tick"
    return 1
  fi
  grep -qxF 'supabase/config.toml' <<<"$diff_files" || return 0
  if ! labels=$(gh pr view "$pr_num" --repo JakubAnderwald/drafto --json labels \
      --jq '[.labels[].name] | join(",")' 2>>"$LOG_FILE"); then
    logerr "WARNING: hosted-config gate: gh pr view #$pr_num failed (transient?); holding #$issue_num this tick"
    return 1
  fi
  hosted_config_gate "$issue_num" "$pr_num" "$sha" "$diff_files" "$labels" "$where"
}

# Slot index (0|1) currently assigned to <issue>, or "" if none. Unlike
# slot_for_issue (which falls back to the first FREE slot for acquisition), this
# only ever returns a slot the issue actually holds — safe for teardown.
slot_held_by_issue() {
  local issue_num="$1"
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-status \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" \
    | jq -r --arg i "$issue_num" \
      '.slots | to_entries | map(select(.value.issueNumber == $i)) | (.[0].key // "")'
}

# Reason the local branch factory/issue-<n> must be KEPT, or "" when deleting
# it is safe. $2 optionally supplies a PR state the caller already knows, to
# skip a redundant API call.
#
# FAILS CLOSED: any doubt — a lookup failure, an unrecognised state — keeps the
# branch. A stray branch ref costs 40 bytes; deleting one that still backs an
# open PR strands every commit on it, because addWorktree then rebuilds the
# worktree from origin/main and the agent silently edits pre-PR files.
#
# STDOUT IS CAPTURED by the caller, so this must never call log().
branch_keep_reason() {
  local issue_num="$1"
  local known_state="${2:-}"
  if [[ "$known_state" == "MERGED" ]]; then echo ""; return 0; fi
  local pr state
  pr=$(find_prior_pr "$issue_num") || { echo "PR lookup failed"; return 0; }
  [[ -n "$pr" ]] || { echo "PR lookup returned nothing"; return 0; }
  if [[ "$pr" == "null" ]]; then echo ""; return 0; fi
  state=$(echo "$pr" | jq -r '.state // ""' 2>/dev/null || echo "")
  case "$state" in
    MERGED) echo "" ;;
    # A CLOSED factory PR is reopen-by-push (see find_prior_pr); dropping the
    # branch would destroy that path.
    OPEN|CLOSED) echo "PR #$(echo "$pr" | jq -r '.number') is $state" ;;
    *) echo "unknown PR state '${state:-<empty>}'" ;;
  esac
}

# ── Detached implement runs: what the other modes need (ADR-0085) ─────────
# Defined up here, before any mode runs, because the teardown helpers below
# call implement_lane_stop from every mode.
#
# implement_lane_held_issues — set IMPLEMENT_LIVE_ISSUES to the cards that have
# a detached implement run in the ledger (" 12 34 "): running, or finished and
# not yet collected. --watch and --release leave those cards alone until
# --implement has collected them; only that tick may act on a run's result.
# When the ledger can't be read, IMPLEMENT_LIVE_KNOWN=0 and it returns 1.
implement_lane_held_issues() {
  local out issues
  IMPLEMENT_LIVE_ISSUES=" "
  IMPLEMENT_LIVE_KNOWN=1
  if out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" status --state-file "$STATE_FILE" 2>>"$LOG_FILE") \
     && issues=$(jq -r '.issues | if type == "array" then join(" ") else error("no issues") end' <<<"$out" 2>>"$LOG_FILE"); then
    IMPLEMENT_LIVE_ISSUES=" $issues "
    return 0
  fi
  IMPLEMENT_LIVE_KNOWN=0
  log "WARNING: couldn't read the detached implement runs (implement-lane.mjs status); any card may be held by one this tick"
  return 1
}

# implement_lane_holds <issue> — exit 0 when <issue> is in IMPLEMENT_LIVE_ISSUES.
implement_lane_holds() {
  [[ "$IMPLEMENT_LIVE_ISSUES" == *" $1 "* ]]
}

# implement_lane_stop <issue> <why> — stop <issue>'s detached implement run, if
# it has one, and drop it from the ledger without handing its result to
# implement_handle_result: the card left the columns the factory works, or its
# worktree is going. SIGTERM, then SIGKILL a minute later (implement-lane.mjs
# kill). Exit 0 only when the answer is ok:true and nothing of the run is left
# (or there was none); 1 otherwise (still alive, ps failed, or the finish was
# refused), and the caller then keeps the worktree, which `git worktree lock`
# also guards while the run lives.
implement_lane_stop() {
  local issue="$1" why="${2:-worktree teardown}" out state run_id
  if ! out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" kill --issue "$issue" --finish 1 --outcome stopped \
      --repo-root "$REPO_ROOT" --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: issue #$issue: couldn't stop its detached implement run, if any ($why)"
    return 1
  fi
  state=$(jq -r '.state // ""' <<<"$out" 2>/dev/null || echo "")
  # ok:false is never "stopped", whatever the state: the processes may be gone
  # while the finish was refused (the ledger now holds another run, or one
  # attached since the stop looked), and that run's worktree must stay.
  if [[ "$(jq -r '.ok == true' <<<"$out" 2>/dev/null || echo false)" != "true" ]]; then
    log "WARNING: issue #$issue: couldn't stop and drop its detached implement run (${state:-no answer}, $(jq -r '.reason // "still running or ps failed"' <<<"$out" 2>/dev/null || echo unknown); $why)"
    return 1
  fi
  case "$state" in
    none) return 0 ;;
    gone)
      run_id=$(jq -r '.runId // ""' <<<"$out" 2>/dev/null || echo "")
      log "Issue #$issue: stopped detached implement run $run_id ($why); its result is not collected"
      return 0 ;;
    *)
      log "WARNING: issue #$issue: unexpected answer stopping its detached implement run (${state:-no answer}; $why)"
      return 1 ;;
  esac
}

# Remove the worktree for <issue>, deleting the local branch only when it no
# longer backs a live PR. $2 optionally passes a known PR state. A detached
# implement run working in it is stopped first, and while anything of it is
# still alive the worktree stays (ADR-0085).
remove_worktree_for() {
  local issue_num="$1"
  local known_state="${2:-}"
  local keep out
  if ! implement_lane_stop "$issue_num" "worktree teardown"; then
    log "Issue #$issue_num: a detached implement run may still be working in the worktree; not removing it this tick"
    return 0
  fi
  keep=$(branch_keep_reason "$issue_num" "$known_state")
  if [[ -n "$keep" ]]; then
    log "Issue #$issue_num: keeping branch factory/issue-$issue_num ($keep); removing worktree only"
    out=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" remove --issue "$issue_num" --root "$REPO_ROOT" --force 2>>"$LOG_FILE" || echo "")
    log_removed_worktree_leftovers "$issue_num" "$out"
    return 0
  fi
  out=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" remove --issue "$issue_num" --root "$REPO_ROOT" --force --delete-branch 2>>"$LOG_FILE" || echo "")
  [[ -n "$out" ]] || out='{}'
  # branchHead is the pre-deletion tip: enough to undo a mistaken teardown with
  # `git branch factory/issue-<n> <oid>`.
  log "Issue #$issue_num: worktree teardown $(echo "$out" | jq -c '{removed,branchDeleted,branchHead}' 2>/dev/null || echo '{}')"
  log_removed_worktree_leftovers "$issue_num" "$out"
}

# log_removed_worktree_leftovers <issue> <worktree-cli remove JSON> — a forced
# removal snapshots uncommitted changes first (ADR-0070): say where they went,
# or that the worktree was left in place because the snapshot failed.
log_removed_worktree_leftovers() {
  local issue_num="$1" ref err
  ref=$(echo "$2" | jq -r '.leftoversRef // ""' 2>/dev/null || echo "")
  err=$(echo "$2" | jq -r '.error // ""' 2>/dev/null || echo "")
  if [[ -n "$ref" ]]; then
    log "Issue #$issue_num: kept the removed worktree's uncommitted changes at $ref (restore: git stash apply $ref)"
  fi
  if [[ -n "$err" ]]; then
    log "WARNING: issue #$issue_num: worktree $err"
  fi
}

# Release the worktree slot + remove the worktree for <issue>, deleting the
# branch only when no live PR still points at it. Safe when no slot is held (a
# card may have reached Approved after its slot was already reclaimed). $2
# optionally passes a PR state the caller already knows. Best-effort throughout.
release_slot_and_worktree() {
  local issue_num="$1"
  local known_state="${2:-}"
  local slot
  # A detached implement run holds the slot while it runs (ADR-0085): stop it
  # first, and keep the slot and worktree while anything of it is alive.
  if ! implement_lane_stop "$issue_num" "slot release"; then
    log "Issue #$issue_num: keeping its slot and worktree while its detached implement run may still be alive"
    return 0
  fi
  slot=$(slot_held_by_issue "$issue_num")
  if [[ -n "$slot" ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$slot" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  remove_worktree_for "$issue_num" "$known_state"
  # A merged card gets no more scenarios: its stored PR diffs go with it.
  [[ "$known_state" == "MERGED" ]] && scenario_diff_prune "$issue_num"
  return 0
}

# free_waiting_slot <issue> <head-sha> <what-it-waits-on> — an In Review card
# that has converged (green, reviewed, no threads) and is now held waiting on
# the operator needs no worktree: only a fix pass uses one, and that acquires a
# slot and rebuilds the worktree from the branch. So free the slot meanwhile,
# rather than stall every other card for as long as the wait lasts (ADR-0070).
# The worktree goes, the branch stays. Not when the worktree holds commits the
# PR lacks (worktree_within_head): removing it would strand them. No-op when the
# card holds no slot, which is every tick of the wait after the first.
free_waiting_slot() {
  local issue_num="$1" head_sha="$2" what="$3"
  [[ -n "$(slot_held_by_issue "$issue_num")" ]] || return 0
  if ! worktree_within_head "$issue_num" "$head_sha"; then
    logerr "Issue #$issue_num: waiting on $what, but its worktree has commits the PR lacks; keeping its slot"
    return 0
  fi
  log "Issue #$issue_num: waiting on $what; freeing its worktree slot meanwhile"
  release_slot_and_worktree "$issue_num"
}

# log_worktree_leftovers <issue> <worktree-cli add JSON> — say where a resumed
# worktree's uncommitted leftovers went, when worktree-cli set some aside to
# fast-forward it to the PR branch (ADR-0070). They are never deleted.
log_worktree_leftovers() {
  local issue_num="$1" ref
  ref=$(echo "$2" | jq -r '.leftoversRef // ""' 2>/dev/null || echo "")
  if [[ -n "$ref" ]]; then
    log "Issue #$issue_num: the worktree was behind the PR with uncommitted leftovers; set them aside at $ref (restore: git stash apply $ref) and fast-forwarded"
  fi
}

# ── Session-limit detection ─────────────────────────────────────────────────
# A `claude -p` call that dies because the shared subscription hit its session
# usage limit exits non-zero with NOTHING on stdout/stderr — the only evidence
# is the last assistant record of the claude session transcript. Rather than
# bump the per-issue retry budget (which burned all 5 of #463's attempts in
# 41 min against a limit that hadn't reset yet), detect the limit and pause the
# whole factory until it resets. Since the loop runs plan→implement→watch→
# release sequentially under one mutex, pausing here also stops the rest of the
# tick at the top-of-script pause gate.
#
# check_session_limit <cwd> <since-iso> [<session-id>]
#   Exit 0 (and set SESSION_LIMIT_RESET_AT / SESSION_LIMIT_REASON) when the
#   claude transcript ended in a limit error newer than <since-iso>: the
#   session's own transcript when <session-id> is given (--implement names its
#   session, ADR-0084), else the newest one for <cwd>. Exit 1 on anything
#   else — fail-open to the normal retry path. SESSION_LIMIT_NOW, when set, is
#   the clock the reset time is read against: a collected detached run's end
#   (ADR-0085), so "resets 10:30am" means the 10:30 after the run, not after
#   the tick that collected it.
check_session_limit() {
  local cwd="$1" since="$2" session="${3:-}" out
  SESSION_LIMIT_RESET_AT=""
  SESSION_LIMIT_REASON=""
  # ${session:+…} adds the flag pair only when there is an id: plain words, no
  # array (bash 3.2 under set -u).
  out=$(node "$SCRIPT_DIR/lib/session-limit.mjs" check --cwd "$cwd" --since "$since" \
    --fallback-min "$FACTORY_LIMIT_FALLBACK_MIN" ${session:+--session-id "$session"} \
    ${SESSION_LIMIT_NOW:+--now "$SESSION_LIMIT_NOW"} 2>>"$LOG_FILE") || return 1
  SESSION_LIMIT_RESET_AT=$(echo "$out" | jq -r '.resetAt // empty' 2>/dev/null || echo "")
  SESSION_LIMIT_REASON=$(echo "$out" | jq -r '.reason // empty' 2>/dev/null || echo "")
  [[ -n "$SESSION_LIMIT_RESET_AT" ]]
}

# pause_for_session_limit — write the timed pause. The caller logs its mode's
# `=== completed ===` line and exits 0 (exit 0 so the failure trap files no
# bogus factory-failure issue). Attempts are intentionally NOT bumped.
pause_for_session_limit() {
  log "Claude session limit hit (${SESSION_LIMIT_REASON:-no detail}); pausing factory until $SESSION_LIMIT_RESET_AT (attempts NOT bumped)"
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:pause-until "$SESSION_LIMIT_RESET_AT" \
    "claude session limit: ${SESSION_LIMIT_REASON:-unknown}" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# Has <issue> already received a comment carrying <marker>? Idempotency guard so
# a re-tick on a parked Approved card doesn't re-post the same notice every cycle.
# Fails CLOSED: on a transient comment-fetch failure (empty output) it returns
# success ("treat as already marked") so the caller SKIPS posting rather than
# spamming the issue every tick during a GitHub hiccup.
issue_has_marker() {
  local issue_num="$1"
  local marker="$2"
  local comments
  if ! comments=$(fetch_issue_comments "$issue_num" 2>/dev/null) || [[ -z "$comments" ]]; then
    return 0
  fi
  echo "$comments" | jq -e --arg m "$marker" 'any(.[]; .body | test($m))' >/dev/null 2>&1
}

# issue_marker_check <issue> <marker> — like issue_has_marker, for a caller that
# must not act until it knows the answer: 0 when a comment from the factory's
# identity (OWNER) carries <marker>, 1 when none does, 2 when the comments
# couldn't be fetched. issue_has_marker stays fail-closed for its callers.
issue_marker_check() {
  local comments
  if ! comments=$(fetch_issue_comments "$1" 2>/dev/null) || [[ -z "$comments" ]]; then
    return 2
  fi
  comments_have_marker "$comments" "$2" && return 0
  return 1
}

# ── Merge conflicts with main (ADR-0061) ────────────────────────────────────
# A PR that conflicts with main can't merge, and GitHub runs no pull_request CI
# on it either, so nothing downstream of In Review can move it on. Wherever a
# conflict turns up — Approved (--release) or In Test (the feedback sweep) — the
# card goes back to In Review, where --watch merges main in and resolves it.

# conflict_handback <item-id> <issue> <pr> <head-sha> <from-column>
# Comment once per PR head (so a second conflict on a later head is announced
# too) and move the card back to In Review. Returns 1 without acting when the
# head SHA is unknown: the marker would be ambiguous, so wait for a clean read.
conflict_handback() {
  local item_id="$1" issue_num="$2" pr_num="$3" head_sha="$4" from="$5"
  if [[ -z "$head_sha" ]]; then
    log "WARNING: PR #$pr_num conflicts but its head SHA is unknown (transient?); retrying next tick"
    return 1
  fi
  local sha12="${head_sha:0:12}"
  log "Issue #$issue_num: PR #$pr_num conflicts with main; moving the card from $from back to In Review"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would comment on #$issue_num and move it from $from to In Review"
    return 0
  fi
  if ! issue_has_marker "$issue_num" "drafto-factory-conflict:$sha12"; then
    local after
    if [[ "$from" == "In Test" ]]; then
      after="It comes back to **In Test** with a fresh preview, so there's no point testing \
this version further."
    else
      after="Merging \`main\` changes the diff, so your approval doesn't carry over: the card \
comes back to **In Test** for you to approve again."
    fi
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
      --body "🏭 **PR #$pr_num conflicts with \`main\`.**

Moving the card from **$from** back to **In Review**: the factory merges \`main\` \
into the branch and resolves the conflicts there. $after

<!-- drafto-factory-conflict:$sha12 -->" >>"$LOG_FILE" 2>&1 || true
  fi
  transition_status "$item_id" "$issue_num" "In Review" || true
}

# rollback_conflict_pass <worktree> <pre-merge-head>
# Undo a conflict pass that didn't finish: abort a merge still in progress and
# drop any commit made on top of <pre-merge-head> that never reached origin. A
# half-merged or diverged worktree would otherwise fail every later tick's
# resume (worktree-cli `add` refuses both), silently and without spending budget.
rollback_conflict_pass() {
  local wt_path="$1" before="$2"
  [[ -n "$wt_path" ]] || return 0
  local args=(merge-abort --path "$wt_path")
  [[ -n "$before" ]] && args+=(--to "$before")
  node "$SCRIPT_DIR/lib/worktree-cli.mjs" "${args[@]}" >>"$LOG_FILE" 2>&1 || true
}

# conflict_pass_verified <worktree> <pr> <merge-json>
# Don't take the agent's "fixed" on trust: the merge must be committed with main
# in it, no conflict marker, new ADR-number clash or migration-order error left. Only then is it pushed
# (the agent commits but never pushes on a conflict pass), so a resolution that
# fails the check never reaches the PR and the rollback can undo all of it.
# Succeeds once the verified commit is on the PR's branch: either the PR already
# shows it, or our push of it was accepted. GitHub's PR view lags a push by a
# few seconds, so reading it right after pushing used to see the old head and
# spend an attempt on a merge that had landed. Every one of the nine "never
# reached the PR" warnings up to 2026-11-10 was that race (ADR-0076). worktree-
# cli's push is a plain, non-force `git push` to origin: it prints
# {"pushed":true,branch,head} only after GitHub accepted the ref, so that output
# is the proof, provided its branch is the PR's own head branch in this repo
# (pr_head_branch, read before the push). Anything else falls back to the PR
# view, as before. Sets CONFLICT_PASS_WHY on failure.
conflict_pass_verified() {
  local wt_path="$1" pr_num="$2" merge_json="$3"
  local main_sha files check head pr_head pr_branch push_out pushed_head=""
  CONFLICT_PASS_WHY=""
  main_sha=$(echo "$merge_json" | jq -r '.mainSha // ""')
  files=$(echo "$merge_json" | jq -c '.conflictedFiles // []')
  if ! check=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" merge-check --path "$wt_path" \
      --main-sha "$main_sha" --files-json "$files" 2>>"$LOG_FILE"); then
    CONFLICT_PASS_WHY="merge-check failed to run"; return 1
  fi
  if [[ "$(echo "$check" | jq -r '.resolved')" != "true" ]]; then
    CONFLICT_PASS_WHY="unresolved: $(echo "$check" | jq -c '{inProgress, unmergedFiles, uncommittedFiles, mainIsAncestor, filesWithMarkers, adrCollisions, adrIndexDuplicates, migrationErrors}')"
    return 1
  fi
  head=$(echo "$check" | jq -r '.head // ""')
  pr_head=$(pr_head_oid "$pr_num")
  if [[ -n "$head" && "$pr_head" != "$head" ]]; then
    pr_branch=$(pr_head_branch "$pr_num")
    log "Conflict pass for PR #$pr_num verified; pushing ${head:0:12}"
    push_out=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" push --path "$wt_path" 2>>"$LOG_FILE") || push_out=""
    [[ -n "$push_out" ]] && echo "$push_out" >>"$LOG_FILE"
    pushed_head=$(echo "$push_out" | jq -r --arg b "$pr_branch" \
      'select(.pushed == true and $b != "" and .branch == $b) | .head // ""' 2>/dev/null) || pushed_head=""
    if [[ -n "$pushed_head" && "$pushed_head" == "$head" ]]; then
      log "Conflict pass for PR #$pr_num: push of ${head:0:12} to $pr_branch accepted (the PR view can take a few seconds to show it)"
      return 0
    fi
    # No proof from the push (it failed, its output didn't parse, or it went to
    # a branch that isn't this PR's): fall back to what the PR shows, in case it
    # landed anyway.
    pr_head=$(pr_head_oid "$pr_num")
  fi
  if [[ -z "$head" || "$pr_head" != "$head" ]]; then
    CONFLICT_PASS_WHY="the resolution never reached the PR (local ${head:0:12}, PR ${pr_head:0:12})"
    return 1
  fi
}

# True (exit 0) when the PR's CI is genuinely green: every branch-protection
# *required* status context is SUCCESS in the rollup. With no required contexts
# configured, falls back to "rollup non-empty, ≥1 SUCCESS, nothing pending". An
# empty/partial rollup (checks never ran) therefore can NOT pass — "no checks" is
# not "green". Reads REQUIRED_CONTEXTS_JSON (fetched once per --release run).
ci_required_green() {
  local pr_view="$1"
  local req_total green_req total success pending
  req_total=$(echo "${REQUIRED_CONTEXTS_JSON:-[]}" | jq 'length' 2>/dev/null || echo 0)
  [[ "$req_total" =~ ^[0-9]+$ ]] || req_total=0
  if [[ "$req_total" -gt 0 ]]; then
    green_req=$(echo "$pr_view" | jq --argjson req "${REQUIRED_CONTEXTS_JSON:-[]}" '
      [ .statusCheckRollup[]? | select((.conclusion // .state // "") == "SUCCESS")
        | (.name // .context // "") ] as $green
      | [ $req[] | select(. as $r | $green | index($r)) ] | length' 2>/dev/null || echo 0)
    [[ "$green_req" =~ ^[0-9]+$ ]] || green_req=0
    [[ "$green_req" -ge "$req_total" ]]
    return
  fi
  total=$(echo "$pr_view" | jq '[.statusCheckRollup[]?] | length' 2>/dev/null || echo 0)
  success=$(echo "$pr_view" | jq '[.statusCheckRollup[]? | select((.conclusion // .state // "") == "SUCCESS")] | length' 2>/dev/null || echo 0)
  pending=$(echo "$pr_view" | jq '[.statusCheckRollup[]? | select((.status // "") == "QUEUED" or (.status // "") == "IN_PROGRESS" or (.state // "") == "PENDING" or (.state // "") == "EXPECTED")] | length' 2>/dev/null || echo 0)
  [[ "$total" =~ ^[0-9]+$ ]] || total=0
  [[ "$success" =~ ^[0-9]+$ ]] || success=0
  [[ "$pending" =~ ^[0-9]+$ ]] || pending=0
  [[ "$total" -gt 0 && "$success" -gt 0 && "$pending" -eq 0 ]]
}

# Fetch branch-protection required status contexts into REQUIRED_CONTEXTS_JSON (a
# JSON array of context names). Falls back to "[]" when protection isn't
# readable. Both --watch and --release call this once per run so their CI gates
# agree on what "failing" and "green" mean.
fetch_required_contexts() {
  REQUIRED_CONTEXTS_JSON=$(gh api "repos/JakubAnderwald/drafto/branches/main/protection/required_status_checks" \
    --jq '[.contexts[]?]' 2>>"$LOG_FILE" || echo "[]")
  [[ -n "$REQUIRED_CONTEXTS_JSON" ]] || REQUIRED_CONTEXTS_JSON="[]"
}

# Count of *failing* rollup checks that are branch-protection required contexts.
# Non-required checks — an advisory bot like CodeRabbit, including its "Review
# rate limited" status — are ignored so they can never trigger the --watch fix
# loop or block the --release merge. Falls back to counting ALL failing checks
# when no required set is configured/readable (conservative: an unknown required
# set must not silently pass a red PR). Reads REQUIRED_CONTEXTS_JSON; prints an
# integer. Same rollup-normalisation + name/context matching as ci_required_green.
pr_failing_required() {
  local pr_view="$1"
  echo "$pr_view" | jq -r --argjson req "${REQUIRED_CONTEXTS_JSON:-[]}" '
    [ .statusCheckRollup[]? | (.conclusion // .state // "") as $c
      | select($c == "FAILURE" or $c == "TIMED_OUT" or $c == "CANCELLED"
               or $c == "ACTION_REQUIRED" or $c == "ERROR" or $c == "STARTUP_FAILURE")
      | (.name // .context // "") ] as $failing
    | if ($req | length) > 0
      then [ $failing[] | select(. as $f | $req | index($f)) ] | length
      else $failing | length
      end' 2>/dev/null || echo 0
}

# Count of *pending* rollup checks among required contexts (fallback: all
# pending). Used by --watch so a non-required check stuck pending (e.g. a bot
# that never reports) can't wedge the In Test advance. Prints an integer.
pr_pending_required() {
  local pr_view="$1"
  echo "$pr_view" | jq -r --argjson req "${REQUIRED_CONTEXTS_JSON:-[]}" '
    [ .statusCheckRollup[]? | select(
        (.status // "") == "QUEUED" or (.status // "") == "IN_PROGRESS"
        or (.state // "") == "PENDING" or (.state // "") == "EXPECTED")
      | (.name // .context // "") ] as $pending
    | if ($req | length) > 0
      then [ $pending[] | select(. as $p | $req | index($p)) ] | length
      else $pending | length
      end' 2>/dev/null || echo 0
}

# Comma-joined names of *failing* checks that are NOT required contexts (advisory
# reds like CodeRabbit). Surfaced in the In Test hand-off so the operator can
# glance at them before Approving, even though they don't block. Empty when the
# required set is unknown (then everything is treated as blocking upstream).
pr_failing_advisory() {
  local pr_view="$1"
  echo "$pr_view" | jq -r --argjson req "${REQUIRED_CONTEXTS_JSON:-[]}" '
    [ .statusCheckRollup[]? | (.conclusion // .state // "") as $c
      | select($c == "FAILURE" or $c == "TIMED_OUT" or $c == "CANCELLED"
               or $c == "ACTION_REQUIRED" or $c == "ERROR" or $c == "STARTUP_FAILURE")
      | (.name // .context // "check") ]
    | ( if ($req | length) > 0 then [ .[] | select(. as $n | $req | index($n) | not) ] else [] end )
    | unique | join(", ")' 2>/dev/null || echo ""
}

# The Vercel preview URL a person clicks, from a `gh pr view --json
# comments,statusCheckRollup` snapshot: the Vercel bot posts a comment with the
# link, and the deployment also surfaces as a rollup target URL, so both are
# searched. Empty when there is none yet. (Not the URL an unattended browser may
# open: that is preview_url_for_sha, the exact per-commit deployment.)
pr_preview_url() {
  echo "$1" | jq -r '
    ([ .comments[]? | select((.author.login // "") | test("vercel"; "i")) | .body ] | last // "")
    + " " +
    ([ .statusCheckRollup[]? | select(((.context // .name // "") | test("vercel"; "i")))
       | (.targetUrl // .detailsUrl // "") ] | join(" "))' 2>/dev/null \
    | grep -oE 'https://[a-zA-Z0-9._-]*vercel\.app[^ )]*' | head -1 || true
}

# The failing *required* checks as a JSON array of {name, c, url}: the base the
# helpers below build on. Same failing-conclusion set, required-set filtering and
# fallback (every check, when the required set is unknown) as pr_failing_required.
pr_failing_required_checks() {
  local pr_view="$1"
  echo "$pr_view" | jq -c --argjson req "${REQUIRED_CONTEXTS_JSON:-[]}" '
    [ .statusCheckRollup[]? | (.conclusion // .state // "") as $c
      | select($c == "FAILURE" or $c == "TIMED_OUT" or $c == "CANCELLED"
               or $c == "ACTION_REQUIRED" or $c == "ERROR" or $c == "STARTUP_FAILURE")
      | { name: (.name // .context // "check"), c: $c, url: (.detailsUrl // .targetUrl // "") } ]
    | if ($req | length) > 0 then [ .[] | select(.name as $n | $req | index($n)) ] else . end' \
    2>/dev/null || echo "[]"
}

# The failing *required* checks, one "name — CONCLUSION (url)" line each. Feeds
# the --watch fix bundle (never hand the fix agent an advisory bot's red to
# "fix") and the CI comments.
pr_failing_required_summary() {
  pr_failing_required_checks "$1" | jq -r '
    [ .[] | (.name + " — " + .c + (if .url != "" then " (" + .url + ")" else "" end)) ]
    | join("\n")' 2>/dev/null || echo ""
}

# job_stopped_step <job-id> — where a GitHub Actions job stopped: "never" when no
# runner picked it up, "gone" when GitHub answers 404 (its run was deleted, so
# no later tick could read it either), otherwise the first step that neither
# succeeded nor was skipped ("" when none). Non-zero when the job can't be read
# for any other reason, which a later tick may get past.
job_stopped_step() {
  local out err rc=0
  err=$(mktemp "${TMPDIR:-/tmp}/job-step.XXXXXX") || return 1
  out=$(gh api "repos/JakubAnderwald/drafto/actions/jobs/$1" \
    --jq 'if ((.steps // []) | length) == 0 and ((.runner_name // "") == "") then "never"
          else ([(.steps // [])[] | select((.conclusion // "") != "success" and (.conclusion // "") != "skipped")
                 | .name][0] // "") end' 2>"$err") || rc=$?
  cat "$err" >>"$LOG_FILE" 2>/dev/null || true
  if [[ "$rc" -ne 0 ]]; then
    if grep -q "HTTP 404" "$err" 2>/dev/null; then
      rm -f "$err"
      echo "gone"
      return 0
    fi
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  printf '%s\n' "$out"
}

# Did CI judge the code? Prints one word for the failing required checks:
#   infra   — every one is a GitHub Actions job that never judged the code:
#             either no runner ever picked it up ("The job was not acquired by
#             Runner of type hosted": no runner, no steps — what parked #654 in
#             Approved for days), or it ran out of time (its timeout-minutes) in
#             a step that can't be the code's fault (is_ci_infra_step: checkout,
#             toolchain setup, caches and artifacts, the browser install,
#             SonarCloud), as a job hung on a download does. Re-running is the
#             fix, not a code change.
#   red     — anything else: a FAILURE / ERROR / STARTUP_FAILURE (a workflow the
#             PR itself may have broken), a job that ran out of time in the
#             install, build or tests (likely a hang in the code), a job someone
#             cancelled by hand (ADR-0041 never re-runs those), or a non-Actions
#             check.
#   unknown — a job lookup failed; the caller retries next tick rather than guess.
classify_failing_required() {
  local checks jobs job cut timed_out
  checks=$(pr_failing_required_checks "$1")
  # A timed-out job may report CANCELLED or TIMED_OUT; both get the step check.
  if ! echo "$checks" | jq -e 'length > 0 and all(.c == "CANCELLED" or .c == "TIMED_OUT")' >/dev/null 2>&1; then
    echo "red"; return 0
  fi
  jobs=$(echo "$checks" | jq -r '.[] | ((.url | capture("/actions/runs/[0-9]+/job/(?<j>[0-9]+)") | .j) // "none")' 2>/dev/null)
  while IFS= read -r job; do
    [[ "$job" =~ ^[0-9]+$ ]] || { echo "red"; return 0; }
    if ! cut=$(job_stopped_step "$job"); then
      echo "unknown"; return 0
    fi
    # A deleted job (404) can't be classified either: as before ADR-0111,
    # "unknown" leaves the card where it is for a later tick, so an Approved
    # card isn't sent back to In Review on it.
    [[ "$cut" == "gone" ]] && { echo "unknown"; return 0; }
    [[ "$cut" == "never" ]] && continue
    is_ci_infra_step "$cut" || { echo "red"; return 0; }
    # Only a timeout: a job someone cancelled by hand stays cancelled. The job
    # id is also its check-run id.
    if ! timed_out=$(gh api "repos/JakubAnderwald/drafto/check-runs/$job/annotations" \
        --jq 'any(.[]; (.message // "") | test("exceeded the maximum execution time"; "i"))' 2>>"$LOG_FILE"); then
      echo "unknown"; return 0
    fi
    [[ "$timed_out" == "true" ]] || { echo "red"; return 0; }
  done <<< "$jobs"
  echo "infra"
}

# is_ci_infra_step <step-name> — exit 0 for a CI step whose hang can't be the
# code's fault: the runner's own set-up, starting or stopping a job container
# (pulling its image), the secrets check, checkout, toolchain setup, cache and
# artifact transfers, a Playwright browser install, and the SonarCloud scan and
# gate (an outside service). The names are the ones GitHub gives the steps of
# .github/workflows/ci.yml ("Run <uses>" or "Run <command>" for an unnamed
# step); a test ties this list to that file. An action's own
# cleanup ("Post Run <uses>") counts as the action does, and so does the
# runner's "Complete job". `pnpm install` is not on it: a dependency or
# lockfile change in the PR can hang it.
is_ci_infra_step() {
  case "${1#Post }" in
    "Set up job" | "Complete job" | "Initialize containers" | "Stop containers" | \
    "Check for required secrets" | "Run actions/checkout@"* | \
    "Run actions/setup-"* | "Run actions/cache@"* | "Run pnpm/action-setup@"* | \
    "Run actions/download-artifact@"* | "Run actions/upload-artifact@"* | \
    "Run SonarSource/"* | *"playwright install"*)
      return 0 ;;
  esac
  return 1
}

# The GitHub Actions run IDs behind the failing required checks, deduped, one per
# line. After an "infra" classification every one of them is an Actions job; a
# red one a no-op fix pass left (ADR-0102) may not be, and a check with no
# Actions run URL (an outside service's status, or none at all) is skipped.
pr_infra_rerun_ids() {
  pr_failing_required_checks "$1" | jq -r '
    [ .[] | ((.url // "") | capture("/actions/runs/(?<id>[0-9]+)")? | .id) ] | unique[]' 2>/dev/null || true
}

# Re-runs already spent on <head_sha> (state field ciRerun = "<sha>:<count>"). 0
# for any other head — a new push re-arms the budget — or an unreadable record.
ci_rerun_count() {
  local issue_num="$1" head_sha="$2" record count
  record=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.ciRerun // ""' 2>/dev/null || echo "")
  count="${record##*:}"
  [[ "${record%%:*}" == "$head_sha" && "$count" =~ ^(0|[1-9][0-9]*)$ ]] || count=0
  echo "$count"
}

# Re-run the cancelled required checks on <head_sha>, at most FACTORY_CI_RERUN_MAX
# times per head SHA (state field ciRerun = "<sha>:<count>"; a new push re-arms
# it). Returns 0 when it acted — re-ran, or is waiting for the run to finish
# first — and the caller waits for a later tick. Returns 1 once the budget is
# spent. `gh run rerun --failed` refuses a run that is still in progress, and
# the run also carries non-required jobs (Mobile/Desktop Checks), so it waits on
# the RUN's status, not the required checks'. The attempt is counted BEFORE
# calling gh, so a re-run GitHub keeps refusing still spends the budget instead
# of retrying every tick forever. <kind> (default "infra") only words the log:
# "noop" is red CI a no-op fix pass left as it was (recover_noop_red_ci,
# ADR-0102), which spends the same budget.
rerun_infra_failures() {
  local issue_num="$1" pr_num="$2" head_sha="$3" pr_view="$4" kind="${5:-infra}"
  local run_ids count id status what why
  what="cancelled required check(s)"
  why="were cancelled before they ran the code (no runner, or timed out while setting up)"
  if [[ "$kind" == "noop" ]]; then
    what="red required check(s) a no-op fix pass left as they were"
    why="are still red on the head a no-op fix pass left unchanged (flaky?)"
  fi
  run_ids=$(pr_infra_rerun_ids "$pr_view")
  [[ -n "$run_ids" ]] || return 1
  while IFS= read -r id; do
    status=$(gh run view "$id" --repo JakubAnderwald/drafto --json status --jq '.status' 2>>"$LOG_FILE" || echo "")
    # An unreadable status is "unknown", not "completed": retry next tick rather
    # than spend an attempt on a re-run GitHub may refuse (run still going).
    if [[ -z "$status" ]]; then
      log "WARNING: couldn't read the status of run $id for PR #$pr_num (transient?); re-running on a later tick"
      return 0
    fi
    if [[ "$status" != "completed" ]]; then
      log "Issue #$issue_num: PR #$pr_num has $what but run $id is still $status; re-running once it finishes"
      return 0
    fi
  done <<< "$run_ids"
  count=$(ci_rerun_count "$issue_num" "$head_sha")
  if [[ "$count" -ge "$FACTORY_CI_RERUN_MAX" ]]; then
    return 1
  fi
  count=$((count + 1))
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would re-run $what on PR #$pr_num (run(s) $(echo "$run_ids" | tr '\n' ' '), attempt $count/$FACTORY_CI_RERUN_MAX)"
    return 0
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" ciRerun "$head_sha:$count" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  log "Issue #$issue_num: PR #$pr_num required check(s) $why; re-running (attempt $count/$FACTORY_CI_RERUN_MAX)"
  while IFS= read -r id; do
    gh run rerun "$id" --failed --repo JakubAnderwald/drafto >>"$LOG_FILE" 2>&1 \
      || log "WARNING: gh run rerun $id --failed refused for PR #$pr_num (counted against the re-run budget)"
  done <<< "$run_ids"
  return 0
}

# One-time (per head SHA) notice that CI could not run on the PR and the factory's
# re-runs are spent. The card stays in <where>: the code isn't the problem, so
# handing it to the Claude fix loop would only burn an attempt. It reports the
# re-runs actually spent on this head (ci_rerun_count), never the knob: with
# FACTORY_CI_RERUN_MAX=0, or the knob lowered mid-way, they differ.
comment_ci_infra_hold() {
  local issue_num="$1" pr_num="$2" head_sha="$3" pr_view="$4" where="$5"
  local sha12="${head_sha:0:12}" summary commands count tried
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  issue_has_marker "$issue_num" "drafto-factory-ci-infra:$sha12" && return 0
  count=$(ci_rerun_count "$issue_num" "$head_sha")
  if [[ "$count" -gt 0 ]]; then
    tried="The factory re-ran them $count time(s) without getting a result."
  else
    tried="The factory didn't re-run them (\`FACTORY_CI_RERUN_MAX\` is $FACTORY_CI_RERUN_MAX)."
  fi
  summary=$(pr_failing_required_summary "$pr_view" | sed 's/^/- /')
  commands=$(pr_infra_rerun_ids "$pr_view" | sed 's/^/gh run rerun /; s/$/ --failed --repo JakubAnderwald\/drafto/')
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "🏭 **CI couldn't run on \`$sha12\`.**

These required checks on PR #$pr_num never judged the code: no runner picked \
them up, or they timed out while setting up.

$summary

$tried Once GitHub Actions is healthy, re-run them:

\`\`\`bash
$commands
\`\`\`

The card stays in **$where** and moves on by itself once they're green.

<!-- drafto-factory-ci-infra:$sha12 -->" >>"$LOG_FILE" 2>&1 || true
}

# Shared by --watch and --release once classify_failing_required said "infra":
# re-run the cancelled jobs, or — budget spent — comment once and hold in <where>.
recover_cancelled_ci() {
  local issue_num="$1" pr_num="$2" head_sha="$3" pr_view="$4" where="$5"
  rerun_infra_failures "$issue_num" "$pr_num" "$head_sha" "$pr_view" && return 0
  log "Issue #$issue_num: PR #$pr_num required check(s) still couldn't run after $(ci_rerun_count "$issue_num" "$head_sha") re-run(s); holding in $where"
  comment_ci_infra_hold "$issue_num" "$pr_num" "$head_sha" "$pr_view" "$where"
}

# ── Red CI a no-op fix pass left as it was (ADR-0102) ───────────────────────
# A --watch fix pass that ends `noop` on red CI found nothing in the code to
# change. Another Claude pass on the same head and the same red checks would
# see the same thing (#899 spent ten of them), so bash records what the pass
# looked at (state field ciNoop) and, the next time it sees exactly that, re-runs
# the checks itself under the ciRerun budget (FACTORY_CI_RERUN_MAX). Once that
# is spent the card goes to Blocked with one comment. A new push changes the
# head SHA and re-arms the card; so does clearing ciNoop by hand.
#
# Two refinements (ADR-0111, after #899 was parked with a green diff): a PR
# that is behind main gets main merged in before any re-run, because a re-run
# of a pull_request workflow tests the same stale merge ref again; and the
# record holds the step each Actions check stopped in, so a re-run that fails
# somewhere else (#899: SonarCloud's scan crashed, then its quality gate failed
# on a real verdict) is a new red for the fix loop, not a repeat.

# pr_ci_noop_key <pr-view-json> — "<head sha>:<entries, sorted, newline-joined>",
# one entry per failing required check: "<name><TAB><step it stopped in>" for a
# GitHub Actions job (job_stopped_step), "<name><TAB><TAB><job id>" (an empty
# step, then the id in a field of its own, so no step name can be taken for
# it) for one whose job couldn't be read this time (ci_noop_repeat reads it
# again or compares it by id later), or the bare name for a check with no Actions job, a job no runner
# picked up ("never": a re-run that gets a runner stops in a real step, and
# that is no new red), a deleted one ("gone"), or one with no unfinished step.
# With "record" as the second argument (record_ci_noop), a job no runner took
# or a deleted one is written like an unread job instead: the no-op pass never
# saw that check fail in a step, so a later failure in a known step must not
# match it on the name alone.
# Nothing when the head or the failing set is unknown. Newline, not comma: a
# matrix job's name ("test (web, mobile)") can hold a comma, and splitting on
# it would match the halves of a name.
pr_ci_noop_key() {
  local pr_view="$1" mode="${2:-}" sha checks name job step entries=""
  sha=$(echo "$pr_view" | jq -r '.headRefOid // ""' 2>/dev/null || echo "")
  [[ -n "$sha" ]] || return 0
  checks=$(pr_failing_required_checks "$pr_view" | jq -r '
    .[] | [ .name, ((.url | capture("/actions/runs/[0-9]+/job/(?<j>[0-9]+)") | .j) // "") ] | @tsv' \
    2>/dev/null || echo "")
  [[ -n "$checks" ]] || return 0
  while IFS=$'\t' read -r name job; do
    [[ -n "$name" ]] || continue
    step=""
    if [[ "$job" =~ ^[0-9]+$ ]]; then
      if ! step=$(job_stopped_step "$job" 2>/dev/null) \
          || { [[ "$mode" == "record" ]] && [[ "$step" == "never" || "$step" == "gone" ]]; }; then
        entries+="$name"$'\t\t'"$job"$'\n'
        continue
      fi
      [[ "$step" == "never" || "$step" == "gone" ]] && step=""
    fi
    if [[ -n "$step" ]]; then
      entries+="$name"$'\t'"$step"$'\n'
    else
      entries+="$name"$'\n'
    fi
  done <<< "$checks"
  entries=$(printf '%s' "$entries" | LC_ALL=C sort -u)
  [[ -n "$entries" ]] || return 0
  echo "$sha:$entries"
}

# record_ci_noop <issue> <pr-view-json> — called by the noop arm on red CI.
record_ci_noop() {
  local issue_num="$1" key
  # A job that couldn't be read, never got a runner or was deleted keeps its id
  # ("<name><TAB><TAB><job id>"): ci_noop_repeat reads its step later, and
  # never takes it for a step-less check.
  key=$(pr_ci_noop_key "$2" record)
  [[ -n "$key" ]] || return 0
  if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
    log "DRY-RUN: would record ciNoop for #$issue_num ($key)"
    return 0
  fi
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" ciNoop "$key" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# ci_noop_repeat <issue> <pr-view-json> — exit 0 when the PR is red on the same
# head SHA a no-op fix pass already saw, and every failing required check is one
# that pass saw red. A subset counts: while a re-run is in flight its faster
# jobs turn red again before the slower ones finish, and a re-run that greens
# some of the checks leaves red the agent already judged. Both go to
# rerun_infra_failures, which waits while the run is in progress.
# Per failing check, against the record's entries of the same name:
#   - no step on either side (a check with no Actions job, a record written
#     before ADR-0111; now, also a job no runner took or one deleted): the
#     same red
#   - a step on both sides: the same red only in the same step (ADR-0111)
#   - a job the record couldn't read (its id in a third field) is read again now; still
#     unreadable, it matches only the same job unread now too, and a step seen
#     now against it is no match (what the pass saw can't be known)
#   - a job unreadable now, against a known step or another unread job: unknown
# Any check with no match, or an unreadable record, is exit 1: the fix loop runs
# as before. Otherwise any unknown is exit 2: a name match could park a new red
# in Blocked unseen, and a fix pass would be spent on a GitHub hiccup, so the
# caller skips the card until the next tick. The record is read first, so a
# card with none, or one for another head, costs no job lookups.
ci_noop_repeat() {
  local issue_num="$1" pr_view="$2" sha key record verdict seen="" line name rest step uid
  record=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.ciNoop // ""' 2>/dev/null || echo "")
  [[ -n "$record" ]] || return 1
  sha=$(echo "$pr_view" | jq -r '.headRefOid // ""' 2>/dev/null || echo "")
  [[ -n "$sha" && "${record%%:*}" == "$sha" ]] || return 1
  key=$(pr_ci_noop_key "$pr_view")
  [[ -n "$key" ]] || return 1
  [[ "$record" == "$key" ]] && return 0
  # Read again a job the no-op pass's record couldn't. Fields are split by
  # hand: tab is IFS whitespace, so `read` would merge the empty step field.
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    name="${line%%$'\t'*}"
    step="" uid=""
    if [[ "$line" == *$'\t'* ]]; then
      rest="${line#*$'\t'}"
      step="$rest"
      if [[ "$rest" == *$'\t'* ]]; then
        step="${rest%%$'\t'*}"
        uid="${rest#*$'\t'}"
      fi
    fi
    if [[ -z "$step" && "$uid" =~ ^[0-9]+$ ]]; then
      # Still no step for it (unreadable, no runner, deleted): it stays an
      # unread job, which a step seen now never matches.
      if ! step=$(job_stopped_step "$uid" 2>/dev/null) || [[ "$step" == "never" || "$step" == "gone" || -z "$step" ]]; then
        seen+="$name"$'\t\t'"$uid"$'\n'
        continue
      fi
    fi
    if [[ -n "$step" ]]; then
      seen+="$name"$'\t'"$step"$'\n'
    else
      seen+="$name"$'\n'
    fi
  done <<< "${record#*:}"
  verdict=$(jq -rn --arg now "${key#*:}" --arg seen "$seen" '
    def entry: split("\t")
      | { name: .[0],
          step: (if length >= 2 and .[1] != "" then .[1] else null end),
          unread: (length >= 3), id: (.[2] // null) };
    def rel($s; $n):
      if $n.unread and $s.unread then (if $n.id == $s.id then "match" else "unknown" end)
      elif $n.unread then (if $s.step == null then "match" else "unknown" end)
      elif $s.unread then (if $n.step == null then "match" else "no" end)
      elif $s.step == null or $n.step == null then "match"
      elif $n.step == $s.step then "match"
      else "no" end;
    ($seen | split("\n") | map(select(. != "")) | map(entry)) as $s
    | ($now | split("\n") | map(select(. != "")) | map(entry)) as $n
    | [ $n[] | . as $e
        | [ $s[] | select(.name == $e.name) | rel(.; $e) ] as $r
        | if ($r | index("match")) != null then "match"
          elif ($r | index("unknown")) != null then "unknown"
          else "no" end ] as $v
    | if ($v | length) == 0 or ($v | index("no")) != null then "no"
      elif ($v | index("unknown")) != null then "unknown"
      else "yes" end' 2>/dev/null || echo "no")
  case "$verdict" in
    yes) return 0 ;;
    unknown) return 2 ;;
  esac
  return 1
}

# comment_ci_noop_hold <issue> <item-id> <pr> <head-sha> <pr-view-json>
# The re-runs are spent and the checks are still red: comment once per head SHA
# (drafto-factory-ci-noop-hold:<sha12>) with the gh run rerun commands, move the
# card to Blocked and free its worktree slot. It holds no lock on anything a
# person needs, and the fix agent has nothing left to try. The slot is kept
# when the worktree holds commits the PR lacks (worktree_within_head, as
# free_waiting_slot does): a noop pass may have committed without pushing, and
# removing the worktree would strand them. A tick that can't
# read the issue's comments, or can't post, leaves the card for the next tick
# rather than park it without the notice. Those transient paths still return 0:
# the --watch loop runs under `set -e`, and a non-zero status there would end
# the whole tick (every later card skipped) and file a factory-failure issue.
comment_ci_noop_hold() {
  local issue_num="$1" item_id="$2" pr_num="$3" head_sha="$4" pr_view="$5"
  local sha12="${head_sha:0:12}" rc=0 summary commands elsewhere count tried
  if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
    log "DRY-RUN: would comment on #$issue_num and move it to Blocked (red CI on ${sha12} after a no-op fix pass and the re-runs)"
    return 0
  fi
  issue_marker_check "$issue_num" "drafto-factory-ci-noop-hold:$sha12" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    log "WARNING: couldn't read #$issue_num's comments (transient?); holding the card in In Review until the next tick"
    return 0
  fi
  if [[ "$rc" -eq 1 ]]; then
    count=$(ci_rerun_count "$issue_num" "$head_sha")
    # ciRerun is one budget per head, shared with the cancelled-check path
    # (rerun_infra_failures), so the count may include re-runs of other checks.
    if [[ "$count" -gt 0 ]]; then
      tried="The factory has used $count automatic re-run(s) on this commit (\`FACTORY_CI_RERUN_MAX\` is ${FACTORY_CI_RERUN_MAX:-2}, shared with re-runs of cancelled checks), and these checks are still red."
    else
      tried="The factory didn't re-run them (\`FACTORY_CI_RERUN_MAX\` is ${FACTORY_CI_RERUN_MAX:-2}, or none of them is a GitHub Actions job)."
    fi
    summary=$(pr_failing_required_summary "$pr_view" | sed 's/^/- /')
    commands=$(pr_infra_rerun_ids "$pr_view" | sed 's/^/gh run rerun /; s/$/ --failed --repo JakubAnderwald\/drafto/')
    # A red check with no Actions run behind it (an outside service's status)
    # has no gh command: name it, so the operator re-runs it where it runs.
    elsewhere=$(pr_failing_required_checks "$pr_view" | jq -r '
      .[] | select((.url // "") | test("/actions/runs/[0-9]+") | not)
      | "# " + .name + ": not a GitHub Actions job; re-run it where it runs"' 2>/dev/null || echo "")
    if [[ -n "$elsewhere" && -n "$commands" ]]; then
      commands+=$'\n'"$elsewhere"
    elif [[ -n "$elsewhere" ]]; then
      commands="$elsewhere"
    fi
    if ! gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
      --body "🏭 **CI is still red on \`$sha12\`, and the fix agent found nothing to change.**

A fix pass on PR #$pr_num ended \`noop\` with these required checks red:

$summary

$tried To try them again:

\`\`\`bash
$commands
\`\`\`

The card is in **Blocked** and its worktree slot is free. Push a fix and drag the \
card back to **In Review** (the new commit re-arms the factory), or re-run the \
checks and drag the card back once they're green. To give the fix agent another pass on this same commit, clear \
the record first: \`node scripts/lib/state-cli.mjs factory:set-issue-field $issue_num ciNoop \"\" --state-file logs/factory-state.json\` \
in \`drafto-factory\`.

<!-- drafto-factory-ci-noop-hold:$sha12 -->" >>"$LOG_FILE" 2>&1; then
      log "WARNING: couldn't post the red-CI hold notice on #$issue_num (transient?); holding the card in In Review until the next tick"
      return 0
    fi
  fi
  transition_status "$item_id" "$issue_num" "Blocked" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastError \
    "red CI on $sha12: a no-op fix pass and the re-runs left it red" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  if ! worktree_within_head "$issue_num" "$head_sha"; then
    logerr "Issue #$issue_num: parked in Blocked, but its worktree has commits the PR lacks; keeping its slot"
    return 0
  fi
  release_slot_and_worktree "$issue_num"
}

# clear_ci_noop <issue> — forget the no-op record (ADR-0102) when a card is
# handed back to In Review for red CI from a later column (--release, the
# Testing stage). The hand-back promises the fix loop, and without this the
# record would send the card straight to Blocked on the same head.
clear_ci_noop() {
  local issue_num="$1"
  [[ "${DRY_RUN:-0}" -eq 1 ]] && return 0
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" ciNoop "" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# recover_noop_red_ci <issue> <item-id> <pr> <head-sha> <pr-view-json> — --watch,
# once ci_noop_repeat matched. A PR behind main gets main merged in first
# (ADR-0111): code the PR never touched can be red only because main has since
# changed it, and a re-run would test the same stale merge again. Otherwise,
# or once the branch-update budget is spent, re-run the red checks (no Claude
# run, no fix attempt), or, the re-run budget spent too, comment once and park
# the card in Blocked.
recover_noop_red_ci() {
  local issue_num="$1" item_id="$2" pr_num="$3" head_sha="$4" pr_view="$5" behind from
  behind=$(pr_behind_main "$head_sha")
  # The compare failed on a head an update was already accepted from: the
  # snapshot may be lagging behind the merge, and a re-run or a park would act
  # on the head it replaced. Wait for a tick that can tell; with no update from
  # this head, a failed compare goes on to the re-runs as before.
  if [[ -z "$behind" ]]; then
    from=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.branchUpdatedFrom // ""' 2>/dev/null || echo "")
    if [[ -n "$from" && "$from" == "$head_sha" ]]; then
      log "Issue #$issue_num: couldn't compare PR #$pr_num with main, and an update from ${head_sha:0:12} was accepted; waiting for a tick that can tell before any re-run"
      return 0
    fi
  fi
  if [[ -n "$behind" && "$behind" -gt 0 ]]; then
    log "Issue #$issue_num: PR #$pr_num is red on ${head_sha:0:12} with the checks a no-op fix pass already looked at, and $behind commit(s) behind main; updating the branch before any re-run (ADR-0111)"
    update_behind_pr "$issue_num" "$pr_num" "$head_sha" "$behind" "instead of re-running a no-op red" 1
    [[ "$BRANCH_UPDATE_RESULT" == "skipped" ]] || return 0
  fi
  log "Issue #$issue_num: PR #$pr_num is red on ${head_sha:0:12} with the checks a no-op fix pass already looked at; re-running them in bash, no Claude run (ADR-0102)"
  rerun_infra_failures "$issue_num" "$pr_num" "$head_sha" "$pr_view" noop && return 0
  log "Issue #$issue_num: PR #$pr_num required check(s) still red after $(ci_rerun_count "$issue_num" "$head_sha") re-run(s); moving to Blocked"
  comment_ci_noop_hold "$issue_num" "$item_id" "$pr_num" "$head_sha" "$pr_view"
}

# Which beta lanes may be dispatched for an In Test card, given the platforms in
# the diff. Prints `lanes=<csv> skipped=<id>:<reason>,...` — a pure string
# function over its args + the knob globals, so it is unit-testable in isolation.
#
# Gating rationale: the post-merge lane stays Phase-D-only, but pre-merge betas
# are a separate opt-in (FACTORY_INTEST_BETA) so turning them on doesn't also
# switch on post-merge auto-dispatch. Desktop has its own knob because CI never
# builds macOS, so a desktop build root is only trusted once a TestFlight build
# from it opens a note.
# $1 platforms JSON.
intest_beta_gate() {
  local platforms="$1"
  local mobile desktop lanes="" skipped="" free_gb
  mobile=$(echo "$platforms" | jq -r '.mobile // false' 2>/dev/null || echo "false")
  desktop=$(echo "$platforms" | jq -r '.desktop // false' 2>/dev/null || echo "false")

  if [[ "$mobile" != "true" && "$desktop" != "true" ]]; then
    echo "lanes= skipped="; return 0
  fi
  if [[ "$FACTORY_INTEST_BETA" != "1" ]]; then
    [[ "$mobile" == "true" ]] && skipped="mobile:FACTORY_INTEST_BETA=0"
    [[ "$desktop" == "true" ]] && skipped="${skipped:+$skipped,}desktop:FACTORY_INTEST_BETA=0"
    echo "lanes= skipped=$skipped"; return 0
  fi
  # Phase B is web-only by contract (parity_violation), so a native dispatch
  # there is incoherent; Phase A never gets this far.
  if [[ "$PHASE" != "C" && "$PHASE" != "D" ]]; then
    [[ "$mobile" == "true" ]] && skipped="mobile:phase-$PHASE"
    [[ "$desktop" == "true" ]] && skipped="${skipped:+$skipped,}desktop:phase-$PHASE"
    echo "lanes= skipped=$skipped"; return 0
  fi
  # A native build needs several GB of artefacts; refuse rather than die mid-build.
  free_gb=$(free_disk_gb)
  if [[ "$free_gb" =~ ^[0-9]+$ ]] && [[ "$free_gb" -lt "$FACTORY_MIN_FREE_DISK_GB" ]]; then
    [[ "$mobile" == "true" ]] && skipped="mobile:low-disk-${free_gb}GB"
    [[ "$desktop" == "true" ]] && skipped="${skipped:+$skipped,}desktop:low-disk-${free_gb}GB"
    echo "lanes= skipped=$skipped"; return 0
  fi

  [[ "$mobile" == "true" ]] && lanes="mobile"
  if [[ "$desktop" == "true" ]]; then
    if [[ "$FACTORY_INTEST_BETA_DESKTOP" == "1" ]]; then
      lanes="${lanes:+$lanes,}desktop"
    else
      skipped="desktop:FACTORY_INTEST_BETA_DESKTOP=0"
    fi
  fi
  echo "lanes=$lanes skipped=$skipped"
}

# ensure_beta_build_root / claim_beta_build_root / release_beta_build_root live in
# scripts/lib/beta-build-root.sh (sourced above), shared with nightly-support.sh.

# Learn how already-dispatched lanes actually ENDED, and re-arm the ones that
# failed.
#
# A lane runs detached for 20-40 minutes; the dispatcher is long gone by the
# time it finishes, so the lane's shell wrapper writes its exit code to
# <log>.exit (see laneShellScript in dispatch-release.mjs). This reads that:
#
#   absent    → still building; leave it alone, UNLESS the log has been silent
#               for FACTORY_LANE_STALE_MIN, which means the wrapper was killed
#               before it could record anything
#   0         → succeeded; stay suppressed
#   non-zero  → failed; drop the lane from intestBetaLanes so the next dispatch
#               retries it, and say so on the issue exactly once
#
# Without this a lane that starts fine and dies at minute 20 is indistinguishable
# from one that shipped — which is how #463's iOS build failed on an Apple HTTP
# 500 with nobody told and no retry ever attempted.
#
# A lane whose wrapper is killed outright (SIGKILL, reboot, launchd restart)
# never writes .exit at all. Treating "absent" as "still building" forever would
# suppress that lane permanently — the same silent non-delivery this whole
# mechanism exists to end — so a lane with no outcome after this long is
# declared dead and retried. Comfortably above a cold iOS+Android build.
# Give up on a lane after this many attempts for one commit. Without a cap a
# deterministically-broken lane (expired cert, genuine build break) rebuilds
# every 5 minutes for ever while the marker keeps the issue quiet about it.
FACTORY_LANE_MAX_ATTEMPTS="${FACTORY_LANE_MAX_ATTEMPTS:-3}"
if ! [[ "$FACTORY_LANE_MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_LANE_MAX_ATTEMPTS='$FACTORY_LANE_MAX_ATTEMPTS'; defaulting to 3" >&2
  FACTORY_LANE_MAX_ATTEMPTS=3
fi

FACTORY_LANE_STALE_MIN="${FACTORY_LANE_STALE_MIN:-120}"
if ! [[ "$FACTORY_LANE_STALE_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_LANE_STALE_MIN='$FACTORY_LANE_STALE_MIN'; defaulting to 120" >&2
  FACTORY_LANE_STALE_MIN=120
fi

# Hard wall-clock cap on one lane, however much it logs (see
# intest_check_lane_outcomes). Observed builds take 4-40 min.
FACTORY_LANE_MAX_MIN="${FACTORY_LANE_MAX_MIN:-240}"
if ! [[ "$FACTORY_LANE_MAX_MIN" =~ ^[1-9][0-9]*$ ]]; then
  echo "WARNING: invalid FACTORY_LANE_MAX_MIN='$FACTORY_LANE_MAX_MIN'; defaulting to 240" >&2
  FACTORY_LANE_MAX_MIN=240
fi

# Terminate a hung lane: its whole process GROUP. dispatch-release.mjs spawns
# each lane detached, so the wrapper leads its own group. That group holds
# fastlane's piped children too (xcodebuild, productbuild, the uploader), which
# never hold the log, and they must die before a retry resets the build root
# under them. The group is found through THIS attempt's log, which only this
# lane holds open, so it can never reach another card's lane. The per-root
# .lock pid could: it belongs to whoever claimed the root last. TERM first,
# then KILL whatever ignored it.
#
# lsof is resolved here, never called by bare name. On macOS it lives only in
# /usr/sbin, which the factory plist's PATH leaves out, so a bare `lsof` was
# "command not found", hidden by 2>/dev/null, and no hung lane was ever killed
# (#659).
# FACTORY_LSOF_BIN, when set, is the only candidate (like FACTORY_CR_CLI_BIN);
# otherwise PATH, then /usr/sbin/lsof. No usable lsof is logged as a WARNING
# and the function still returns 0, so the callers re-arm as before. The knob
# is read here rather than defaulted at the top level so the tests, which
# extract only this function, see it too.
kill_lane_holding_log() {
  local log_path="$1" lsof_bin tried pid pgid pgids=""
  if [[ -n "${FACTORY_LSOF_BIN:-}" ]]; then
    lsof_bin="$FACTORY_LSOF_BIN"
    tried="FACTORY_LSOF_BIN=$FACTORY_LSOF_BIN"
  else
    lsof_bin=$(command -v lsof 2>/dev/null || true)
    [[ -f "$lsof_bin" && -x "$lsof_bin" ]] || lsof_bin=/usr/sbin/lsof
    tried="PATH and /usr/sbin/lsof"
  fi
  if [[ ! -f "$lsof_bin" || ! -x "$lsof_bin" ]]; then
    log "WARNING: no usable lsof ($tried); cannot kill whatever still holds $log_path"
    return 0
  fi
  # lsof -t exits 1 when nothing holds the file, the usual case for a lane that
  # already died, so that stays silent.
  for pid in $("$lsof_bin" -t -- "$log_path" 2>/dev/null || true); do
    pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)
    # Never signal group 0/1 or our own group: that would take down the factory.
    [[ "$pgid" =~ ^[0-9]+$ && "$pgid" -gt 1 && "$pgid" != "$(ps -o pgid= -p $$ | tr -d ' ')" ]] || continue
    [[ " $pgids " == *" $pgid "* ]] || pgids="$pgids $pgid"
  done
  [[ -n "${pgids// /}" ]] || return 0
  log "Killing hung lane process group(s) holding $log_path:$pgids"
  for pgid in $pgids; do kill -TERM -- "-$pgid" 2>/dev/null || true; done
  sleep "${FACTORY_LANE_KILL_GRACE_SEC:-10}"
  for pgid in $pgids; do kill -KILL -- "-$pgid" 2>/dev/null || true; done
}

# Whole minutes since an ISO-8601 UTC timestamp, or a huge number if it can't be
# parsed (an unparseable stamp must not read as "just dispatched" and suppress a
# lane for ever). BSD date on macOS; -j -f parses rather than sets.
iso_age_min() {
  local iso="$1" epoch now
  # Validate the shape OURSELVES rather than relying on date(1) to reject
  # garbage: BSD and GNU disagree about what they will accept, so delegating
  # the check made the result platform-dependent.
  [[ "$iso" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
    || { echo 999999; return 0; }
  # BSD (macOS, where the factory runs) then GNU (ubuntu, where CI runs): `-j`
  # does not exist in coreutils, so a BSD-only form returned the sentinel for
  # EVERY timestamp on Linux.
  epoch=$(date -j -u -f "%Y-%m-%dT%H:%M:%SZ" "$iso" "+%s" 2>/dev/null \
    || date -u -d "$iso" "+%s" 2>/dev/null || echo "")
  [[ -n "$epoch" ]] || { echo 999999; return 0; }
  now=$(date -u "+%s")
  echo $(( (now - epoch) / 60 ))
}

# Attempt count for <lane> from an "a:1,b:2" CSV; 0 when absent.
lane_attempt_of() {
  local csv="$1" lane="$2" pair
  for pair in $(echo "$csv" | tr ',' ' '); do
    case "$pair" in "${lane}:"*) echo "${pair#*:}"; return 0 ;; esac
  done
  echo 0
}

# Set <lane> to <n> in an "a:1,b:2" CSV, preserving the other entries.
lane_attempt_set() {
  local csv="$1" lane="$2" n="$3" pair out=""
  for pair in $(echo "$csv" | tr ',' ' '); do
    case "$pair" in
      ""|"${lane}:"*) ;;
      *) out="${out:+$out,}$pair" ;;
    esac
  done
  echo "${out:+$out,}${lane}:${n}"
}

# lane_exit_epoch <file> — when <file> was last written, in seconds since the
# epoch (GNU stat, then BSD), or now when neither can say.
lane_exit_epoch() {
  local t
  t=$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true)
  [[ "$t" =~ ^[0-9]+$ ]] || t=$(date +%s)
  echo "$t"
}

# intest_reuse_fresh <built-at-csv> <lane> — 0 when <lane>'s last successful
# build (intestBetaBuiltAt, "mobile:<epoch>,…") finished less than
# FACTORY_INTEST_BETA_REUSE_MAX_DAYS ago (ADR-0081). An unknown time is never
# fresh: TestFlight expires builds after 90 days.
intest_reuse_fresh() {
  local at
  at=$(lane_attempt_of "$1" "$2")
  [[ "$at" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ $(( $(date +%s) - at )) -lt $(( ${FACTORY_INTEST_BETA_REUSE_MAX_DAYS:-60} * 86400 )) ]]
}

# intest_reused_json <reused-csv> [<lanes-csv>] — intestBetaReused
# ("mobile:<sha40>,…") as betaDispatch's reused list, [{id, fromSha, builds: []}],
# keeping only <lanes-csv> when it is given. intest_reused_builds fills builds.
intest_reused_json() {
  jq -nc --arg r "${1:-}" --arg only "${2-__all__}" '
    [ $r | split(",")[] | select(test("^[a-z]+:[0-9a-f]{40}$")) | split(":")
      | select(.[0] as $id | $only == "__all__" or ($only | split(",") | index($id)))
      | { id: .[0], fromSha: .[1], builds: [] } ]' 2>/dev/null || echo "[]"
}

# intest_reused_builds <beta-json> <comments-json> — <beta-json> with each
# .reused[] entry's build numbers filled in from the notices its lane posted
# (comment-intest-build.mjs): an OWNER comment carrying
# drafto-factory-intest-build:<platform>:<n> and "@ `<fromSha12>`", for that
# lane's platforms (mobile: android, ios; desktop: macos). The latest notice
# per platform wins, since a retried lane posts again. Anyone can comment on a
# public repo, hence OWNER only. Prints <beta-json> unchanged when it has no
# reused entry or anything fails. The comments go on stdin: an issue's
# comments can outgrow an argument.
intest_reused_builds() {
  local out
  out=$(jq -c --argjson beta "$1" '. as $c | $beta
    | if ((.reused // []) | length) == 0 then . else
        .reused |= map(. as $r | (($r.fromSha // "") | .[0:12]) as $s
          | ({ mobile: ["android", "ios"], desktop: ["macos"] }[$r.id] // []) as $plats
          | .builds = ([ $c[]? | select(.authorAssociation == "OWNER") | (.body // "")
              | select(($s | length) == 12 and contains("@ `" + $s + "`"))
              | match("drafto-factory-intest-build:([a-z]+):([0-9]+)"; "g")
              | { platform: .captures[0].string, build: .captures[1].string }
              | select(.platform as $p | $plats | index($p)) ]
            | reduce .[] as $b ({}; .[$b.platform] = $b) | [ .[] ] | sort_by(.platform)))
      end' <<<"${2:-[]}" 2>/dev/null) && [[ -n "$out" ]] || out="$1"
  printf '%s\n' "$out"
}

# $1 issue, $2 head sha, $3 pr number.
intest_check_lane_outcomes() {
  local issue_num="$1" sha="$2" pr_num="${3:-}"
  local state_json prior_sha prior_lanes prior_attempts dispatched_at lane exit_file
  local log_file_path code lane_attempt kept="" changed=0 give_up
  local reason new_attempts attempts_changed=0 lane_at_csv lane_started lane_age_min
  local built built_at reused built_changed=0

  state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
  prior_sha=$(echo "$state_json" | jq -r '.intestBetaSha // ""' 2>/dev/null || echo "")
  prior_lanes=$(echo "$state_json" | jq -r '.intestBetaLanes // ""' 2>/dev/null || echo "")
  dispatched_at=$(echo "$state_json" | jq -r '.intestBetaAt // ""' 2>/dev/null || echo "")
  prior_attempts=$(echo "$state_json" | jq -r '.intestBetaAttempts // ""' 2>/dev/null || echo "")
  lane_at_csv=$(echo "$state_json" | jq -r '.intestBetaLaneAt // ""' 2>/dev/null || echo "")
  built=$(echo "$state_json" | jq -r '.intestBetaBuilt // ""' 2>/dev/null || echo "")
  built_at=$(echo "$state_json" | jq -r '.intestBetaBuiltAt // ""' 2>/dev/null || echo "")
  reused=$(echo "$state_json" | jq -r '.intestBetaReused // ""' 2>/dev/null || echo "")
  new_attempts="$prior_attempts"
  # Only meaningful for the commit currently under test.
  [[ -n "$sha" && "$prior_sha" == "$sha" && -n "$prior_lanes" ]] || return 0

  for lane in $(echo "$prior_lanes" | tr ',' ' '); do
    [[ -n "$lane" ]] || continue
    # Reused from an earlier commit's build (ADR-0081): nothing was built for
    # this head, so there is no log or exit code to read. intest_dispatch_betas
    # never lists a reused lane here, so this only guards a hand-edited or
    # half-written record. A lane with an attempt on record was dispatched for
    # this head, and its outcome is read as usual.
    if [[ ",$reused," == *",${lane}:"* && "$(lane_attempt_of "$prior_attempts" "$lane")" == "0" ]]; then
      kept="${kept:+$kept,}$lane"
      continue
    fi
    # Same scoping key the dispatcher used, so we read OUR dispatch's outcome
    # and never a concurrent card's or a post-merge lane's.
    # Per ATTEMPT, not per commit: a lane declared stale may still be alive
    # (the check is a timeout, not a death certificate) and would otherwise
    # write its exit code over the retry that replaced it.
    lane_attempt=$(lane_attempt_of "$prior_attempts" "$lane")
    if [[ "$lane_attempt" -lt 1 ]]; then
      # No recorded attempt — state written before intestBetaAttempts existed.
      # Treat it as attempt 1 and PERSIST that, because intest_dispatch_betas
      # derives the next attempt number from this same field. Left unwritten it
      # computes 0+1=1 and re-uses the artefact paths of the attempt that just
      # failed, while this function has already logged "re-arming attempt 2" —
      # one lane, two numbers, and a stale .exit the next check would misread.
      lane_attempt=1
      new_attempts=$(lane_attempt_set "$new_attempts" "$lane" 1)
      attempts_changed=1
    fi
    log_file_path="$LOG_DIR/beta-lane-${lane}-${issue_num}-${sha:0:12}-a${lane_attempt}.log"
    exit_file="${log_file_path}.exit"
    reason=""
    # This lane's own age. intestBetaAt is shared and reset by any lane's
    # re-dispatch, so it is only the fallback for state written before
    # intestBetaLaneAt existed.
    lane_started=$(lane_attempt_of "$lane_at_csv" "$lane")
    if [[ "$lane_started" =~ ^[1-9][0-9]*$ ]]; then
      lane_age_min=$(( ($(date +%s) - lane_started) / 60 ))
    elif [[ -n "$dispatched_at" ]]; then
      lane_age_min=$(iso_age_min "$dispatched_at")
    else
      lane_age_min=0
    fi
    if [[ ! -f "$exit_file" ]]; then
      # No outcome yet. Still building, or dead without a trace?
      #
      # Judge by the LOG's mtime, i.e. silence rather than elapsed time — a real
      # build chatters constantly (the observed ones ran 4-10 min), so 120 min of
      # nothing means the wrapper is gone. If the log is missing entirely (the
      # openSync fell back to "ignore"), fall back to how long ago the dispatch
      # was recorded; otherwise a lane with neither artefact would be suppressed
      # for ever — the exact silent non-delivery this mechanism exists to end.
      #
      # Silence alone misses a lane that is alive but stuck in a loop that
      # keeps logging: #623's desktop lane logged "Waiting for App Store Connect
      # to finish processing" every 32 s for 3 days, so its log never went
      # stale. It held the desktop build root the whole time. So a lane still
      # running FACTORY_LANE_MAX_MIN after dispatch is killed and counts as
      # failed, however chatty it is.
      if [[ -f "$log_file_path" ]]; then
        if [[ -n "$(find "$log_file_path" -mmin "+$FACTORY_LANE_STALE_MIN" 2>/dev/null)" ]]; then
          # Usually already dead, but a silent group that is still alive would
          # hold the root lock, or outlive a retry that resets the root under it.
          [[ "$DRY_RUN" -eq 0 ]] && kill_lane_holding_log "$log_file_path"
          reason="produced no output for over ${FACTORY_LANE_STALE_MIN} min and never recorded an exit code (killed?)"
        elif [[ "$lane_age_min" -gt "$FACTORY_LANE_MAX_MIN" ]]; then
          [[ "$DRY_RUN" -eq 0 ]] && kill_lane_holding_log "$log_file_path"
          reason="was still running ${FACTORY_LANE_MAX_MIN}+ min after dispatch with no exit code (hung; killed)"
        else
          kept="${kept:+$kept,}$lane"        # still building
          continue
        fi
      elif [[ -n "$lane_started$dispatched_at" ]] && [[ "$lane_age_min" -gt "$FACTORY_LANE_STALE_MIN" ]]; then
        reason="left no log and no exit code ${FACTORY_LANE_STALE_MIN}+ min after dispatch (killed before it could write?)"
      else
        kept="${kept:+$kept,}$lane"          # too early to call
        continue
      fi
    else
      # No pipe: `tr | head` hands tr SIGPIPE once head has its bytes, so the
      # pipeline exits 141 and `set -o pipefail` would kill the whole tick.
      code=$(tr -cd '0-9' <"$exit_file" 2>/dev/null || true)
      code="${code:0:4}"
      if [[ "$code" == "0" ]]; then
        kept="${kept:+$kept,}$lane"          # succeeded — stay suppressed
        # The lane's last successful build, which a later head may reuse
        # (ADR-0081), and when it finished, which caps how long it may be.
        if [[ "$(lane_attempt_of "$built" "$lane")" != "$sha" ]]; then
          built=$(lane_attempt_set "$built" "$lane" "$sha")
          built_at=$(lane_attempt_set "$built_at" "$lane" "$(lane_exit_epoch "$exit_file")")
          built_changed=1
        fi
        # A retry that succeeds must retract its own failure notice. GitHub
        # comments are append-only, so an earlier "the mobile beta build failed"
        # stays the last word on the issue unless something supersedes it — which
        # is precisely what a tester read on #463 while a working build sat on
        # TestFlight. Marker-guarded, so it posts once per lane per commit.
        if [[ "$DRY_RUN" -eq 0 ]] \
          && issue_has_marker "$issue_num" "drafto-factory-beta-failed:${lane}:${sha:0:12}" \
          && ! issue_has_marker "$issue_num" "drafto-factory-beta-recovered:${lane}:${sha:0:12}"; then
          gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
            --body "🏭 **The \`$lane\` beta build succeeded on retry.**

Disregard the earlier \`$lane\` failure notice for \`${sha:0:12}\` — a later attempt \
completed and the build has been uploaded to its beta channel.

<!-- drafto-factory-beta-recovered:${lane}:${sha:0:12} -->" >>"$LOG_FILE" 2>&1 || true
        fi
        continue
      fi
      if [[ -z "$code" ]]; then
        # Present but empty: the wrapper is mid-write, or the write was cut
        # short. Neither is evidence of failure — look again next tick, and let
        # the staleness timeout catch it if it never resolves.
        kept="${kept:+$kept,}$lane"
        continue
      fi
      reason="exited $code"
    fi

    changed=1
    give_up=0
    [[ "$lane_attempt" -ge "$FACTORY_LANE_MAX_ATTEMPTS" ]] && give_up=1
    if [[ "$give_up" -eq 1 ]]; then
      log "Issue #$issue_num: beta lane '$lane' $reason for ${sha:0:12}; attempt $lane_attempt of $FACTORY_LANE_MAX_ATTEMPTS — giving up"
      # Keep it in the confirmed set so nothing re-dispatches it: the retry
      # budget for this commit is spent. A new commit clears the slate.
      kept="${kept:+$kept,}$lane"
    else
      log "Issue #$issue_num: beta lane '$lane' $reason for ${sha:0:12}; re-arming attempt $((lane_attempt + 1))"
    fi
    if [[ "$DRY_RUN" -eq 0 ]] \
      && ! issue_has_marker "$issue_num" "drafto-factory-beta-failed:${lane}:${sha:0:12}"; then
      gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
        --body "🏭 **The \`$lane\` beta build failed.**

It $reason while building PR #${pr_num:-?} at \`${sha:0:12}\` (attempt $lane_attempt of \
$FACTORY_LANE_MAX_ATTEMPTS), so the build promised above never landed. \
$(if [[ "$give_up" -eq 1 ]]; then \
    printf '%s' "The retry budget for this commit is now spent — no further attempts will run. Push a fix, or build it by hand."; \
  elif [[ "$FACTORY_INTEST_BETA" != "1" ]]; then \
    printf '%s' "Pre-merge beta dispatch is currently switched off, so no retry will run until an operator re-enables it."; \
  else \
    printf '%s' "The factory will retry on the next cycle, subject to the same disk / knob gates as the first attempt."; \
  fi)

Log on the build machine: \`$log_file_path\`

<!-- drafto-factory-beta-failed:${lane}:${sha:0:12} -->" >>"$LOG_FILE" 2>&1 || true
    fi
  done

  if [[ "$changed" -eq 1 && "$DRY_RUN" -eq 0 ]]; then
    # Dropping the lane from the confirmed set is what re-arms the retry.
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
      intestBetaLanes "$kept" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  # Backfilled legacy attempt numbers, so the dispatcher agrees with what was
  # logged above. Written even when nothing was re-armed: a lane still building
  # needs the same backfill before ITS outcome is read.
  if [[ "$attempts_changed" -eq 1 && "$DRY_RUN" -eq 0 ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
      intestBetaAttempts "$new_attempts" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  if [[ "$built_changed" -eq 1 && "$DRY_RUN" -eq 0 ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-fields "$issue_num" \
      intestBetaBuilt "$built" intestBetaBuiltAt "$built_at" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  return 0
}

# intest_beta_reuse_decide <issue> <head-sha> <lanes-csv> <state-json>
# ADR-0081. For a new PR head, decide which of <lanes-csv> can keep the beta
# built at an earlier commit instead of building again. A lane qualifies when
# its last successful build (intestBetaBuilt) is from a commit whose compare
# with the head (`gh api …/compare/<built>...<head>`) is `ahead` or `identical`
# with fewer than 300 files, none of which laneNeedsRebuild counts as an input
# of that lane. Merges from main are in that tree diff, so they count too. A
# lane of the previous head whose .exit says 0 is a successful build even when
# no outcome check saw it. Anything else (no build, an API error, a rebase, too
# many files) leaves the lane out, so it is dispatched as before.
#
# A build older than FACTORY_INTEST_BETA_REUSE_MAX_DAYS, or of unknown age, is
# not reused either.
#
# Prints the reused lanes as intestBetaReused ("mobile:<built-sha40>,…").
# When it decided anything it records the decision for the head in ONE state
# write: intestBetaSha moves to the head with the previous head's lanes and
# retry budget cleared (a new head drops those anyway), so later ticks read the
# decision back instead of calling the API again. No lane is confirmed started,
# so the dispatch retry stays armed. Returns 1 when that write fails: nothing is
# recorded then, and the caller must not dispatch this tick. Logs via logerr
# only: the caller captures its stdout.
intest_beta_reuse_decide() {
  local issue_num="$1" sha="$2" lanes="$3" state_json="$4"
  local built built_at prev_sha prev_lanes prev_attempts lane from n exit_file code cmp="" cmp_from="" status count verdict
  local reused="" evaluated=0 built_changed=0 fields=()
  [[ "${FACTORY_INTEST_BETA_REUSE:-1}" == "1" && "$sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  built=$(echo "$state_json" | jq -r '.intestBetaBuilt // ""' 2>/dev/null || echo "")
  built_at=$(echo "$state_json" | jq -r '.intestBetaBuiltAt // ""' 2>/dev/null || echo "")
  prev_sha=$(echo "$state_json" | jq -r '.intestBetaSha // ""' 2>/dev/null || echo "")
  prev_lanes=$(echo "$state_json" | jq -r '.intestBetaLanes // ""' 2>/dev/null || echo "")
  prev_attempts=$(echo "$state_json" | jq -r '.intestBetaAttempts // ""' 2>/dev/null || echo "")
  if [[ "$prev_sha" =~ ^[0-9a-f]{40}$ && "$prev_sha" != "$sha" ]]; then
    for lane in $(echo "$prev_lanes" | tr ',' ' '); do
      n=$(lane_attempt_of "$prev_attempts" "$lane")
      [[ "$n" =~ ^[1-9][0-9]*$ ]] || continue
      exit_file="$LOG_DIR/beta-lane-${lane}-${issue_num}-${prev_sha:0:12}-a${n}.log.exit"
      [[ -f "$exit_file" ]] || continue
      code=$(tr -cd '0-9' <"$exit_file" 2>/dev/null || true)
      [[ "$code" == "0" && "$(lane_attempt_of "$built" "$lane")" != "$prev_sha" ]] || continue
      built=$(lane_attempt_set "$built" "$lane" "$prev_sha")
      built_at=$(lane_attempt_set "$built_at" "$lane" "$(lane_exit_epoch "$exit_file")")
      built_changed=1
    done
  fi
  for lane in $(echo "$lanes" | tr ',' ' '); do
    from=$(lane_attempt_of "$built" "$lane")
    [[ "$from" =~ ^[0-9a-f]{40}$ ]] || continue
    evaluated=1
    if ! intest_reuse_fresh "$built_at" "$lane"; then
      logerr "Issue #$issue_num: the $lane beta from ${from:0:12} is over ${FACTORY_INTEST_BETA_REUSE_MAX_DAYS:-60} days old, or of unknown age; building it again"
      continue
    fi
    if [[ "$from" != "$sha" ]]; then
      # One line each: the status, the file count, then every path, a rename's
      # old one too (a file moved out of the lane's app changes the lane). Both
      # lanes usually share a build commit, so one call serves both.
      if [[ "$from" != "$cmp_from" ]]; then
        cmp_from="$from"
        if ! cmp=$(gh api "repos/JakubAnderwald/drafto/compare/${from}...${sha}" \
            --jq '([.status, (.files | length)] + [ .files[] | .filename, (.previous_filename // empty) ]) | .[]' \
            2>>"$LOG_FILE"); then
          cmp=""
        fi
      fi
      if [[ -z "$cmp" ]]; then
        logerr "Issue #$issue_num: couldn't compare ${from:0:12}...${sha:0:12} for the $lane beta; building it again"
        continue
      fi
      status=$(sed -n 1p <<<"$cmp")
      count=$(sed -n 2p <<<"$cmp")
      if [[ "$status" != "ahead" && "$status" != "identical" ]] \
          || ! [[ "$count" =~ ^[0-9]+$ ]] || [[ "$count" -ge 300 ]]; then
        logerr "Issue #$issue_num: ${from:0:12}...${sha:0:12} is '${status:-?}' with ${count:-?} file(s); building the $lane beta again"
        continue
      fi
      verdict=$(sed -n '3,$p' <<<"$cmp" \
        | node "$SCRIPT_DIR/lib/dispatch-release.mjs" lane-reuse --lane "$lane" --files-file - 2>>"$LOG_FILE" \
        | jq -r 'if .rebuild == false then "reuse" else "rebuild " + ((.triggers // [])[0] // "?") end' 2>/dev/null \
        || echo "")
      if [[ "$verdict" != "reuse" ]]; then
        logerr "Issue #$issue_num: beta lane $lane needs a new build at ${sha:0:12} (${verdict:-lane-reuse failed})"
        continue
      fi
    fi
    reused=$(lane_attempt_set "$reused" "$lane" "$from")
    logerr "Issue #$issue_num: beta lane $lane reused from ${from:0:12} at ${sha:0:12}: nothing it builds from changed"
  done
  if [[ "$DRY_RUN" -eq 0 ]]; then
    if [[ "$built_changed" -eq 1 ]]; then
      fields+=(intestBetaBuilt "$built" intestBetaBuiltAt "$built_at")
    fi
    if [[ "$evaluated" -eq 1 ]]; then
      fields+=(intestBetaLanes "" intestBetaAttempts "" intestBetaReused "$reused" intestBetaSha "$sha")
    fi
    # One load-modify-save, so the decision lands whole or not at all.
    if [[ ${#fields[@]} -gt 0 ]] \
        && ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-fields "$issue_num" "${fields[@]}" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 \
        && [[ "$evaluated" -eq 1 ]]; then
      logerr "WARNING: Issue #$issue_num: couldn't record the beta reuse decision for ${sha:0:12}; dispatching nothing this tick"
      echo "$reused"
      return 1
    fi
  fi
  echo "$reused"
}

# intest_reused_valid <reused-csv> <state-json> — the entries of <reused-csv>
# (intestBetaReused) a tester may still be sent to: the build is still the
# lane's last successful one (intestBetaBuilt) and finished less than
# FACTORY_INTEST_BETA_REUSE_MAX_DAYS ago (intestBetaBuiltAt). Pure: every
# reader of the field filters through this, so an expired, unknown-age or
# superseded entry is never reported as reusable, even on a tick where the
# dispatch didn't run (ADR-0081).
intest_reused_valid() {
  local reused="$1" state_json="$2" built built_at pair lane from kept=""
  built=$(echo "$state_json" | jq -r '.intestBetaBuilt // ""' 2>/dev/null || echo "")
  built_at=$(echo "$state_json" | jq -r '.intestBetaBuiltAt // ""' 2>/dev/null || echo "")
  for pair in $(echo "$reused" | tr ',' ' '); do
    lane="${pair%%:*}"
    from="${pair#*:}"
    if [[ "$(lane_attempt_of "$built" "$lane")" == "$from" ]] && intest_reuse_fresh "$built_at" "$lane"; then
      kept="${kept:+$kept,}$pair"
    fi
  done
  echo "$kept"
}

# intest_reused_drop_stale <issue> <reused-csv> <state-json> — <reused-csv>
# without the lanes whose build may no longer be tested: it is no longer the
# lane's last successful build, or it is over FACTORY_INTEST_BETA_REUSE_MAX_DAYS
# old. A reused build ages while its head waits in In Test, so the dispatch
# checks this on every tick, not only when it decides. A dropped lane is
# written back at once (the verification report reads the field), and is then
# dispatched as missing. Logs via logerr only: the caller captures its stdout.
intest_reused_drop_stale() {
  local issue_num="$1" reused="$2" state_json="$3" pair kept
  kept=$(intest_reused_valid "$reused" "$state_json")
  for pair in $(echo "$reused" | tr ',' ' '); do
    [[ ",$kept," == *",$pair,"* ]] && continue
    logerr "Issue #$issue_num: the reused ${pair%%:*} beta from $(echo "${pair#*:}" | cut -c1-12) is over ${FACTORY_INTEST_BETA_REUSE_MAX_DAYS:-60} days old or no longer its last build; building it again"
  done
  if [[ "$kept" != "$reused" && "$DRY_RUN" -eq 0 ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
      intestBetaReused "$kept" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  echo "$kept"
}

# Dispatch pre-merge beta builds for an In Test card, so a native change is
# testable BEFORE the merge gate rather than only after it.
#
# Idempotency is SHA-keyed (intestBetaSha), not marker-keyed: a marker is
# monotonic, which is right post-merge (one merge, one build) but wrong here,
# where In Test → feedback → In Test must produce a build of the new code.
# Prints the betaDispatch JSON the In Test comment reports from.
# $1 issue, $2 pr-num, $3 sha, $4 platforms JSON.
intest_dispatch_betas() {
  local issue_num="$1" pr_num="$2" sha="$3" platforms="$4"
  local gate lanes skipped prior_sha root_flags="" mobile_root desktop_root
  local dispatch_json="" dispatched skipped_json manual="[]"

  gate=$(intest_beta_gate "$platforms")
  lanes=$(echo "$gate" | sed -E 's/.*lanes=([^ ]*).*/\1/')
  skipped=$(echo "$gate" | sed -E 's/.*skipped=([^ ]*).*/\1/')

  # Manual commands for every lane we are NOT building, so the comment always
  # tells the tester how to get that platform themselves.
  # Keyed by platform: with both natives skipped an unkeyed list leaves the
  # scenario writer guessing which command belongs to which platform.
  #
  # Both commands build in a fresh worktree of the PR branch, never in the
  # primary checkout (a `git checkout` there would move the operator's working
  # tree onto a PR branch) and never in a factory build root (the factory
  # hard-resets those). Desktop installs like mobile since ADR-0067.
  #
  # With both natives skipped the tester runs both commands, one after the
  # other and often in one shell, so they share ONE worktree. Each starts from
  # its checkout's top level (the first leaves the shell in apps/mobile) and
  # reuses ../drafto-<n> when it exists. Inside it, the command fetches the PR
  # branch and checks out exactly what it fetched (FETCH_HEAD, detached), so it
  # builds the current PR head:
  #   - after an earlier In Test round, or a rebase;
  #   - when the shell started in another repo.
  # Detached also means no local branch to go stale, and no clash with the
  # factory's own worktree, which has factory/issue-<n> checked out.
  # DRAFTO_INTEST_ISSUE marks it a pre-merge build, as dispatch-premerge does:
  # the lane posts the build number on the card and never tags the unmerged
  # commit as a release.
  manual=$(jq -nc --arg skipped "$skipped" --arg issue "$issue_num" '
    ("cd \"$(git rev-parse --show-toplevel)\"" +
     " && { [ -d ../drafto-" + $issue + " ] || git worktree add --detach ../drafto-" + $issue + "; }" +
     " && cd ../drafto-" + $issue + " && git fetch origin factory/issue-" + $issue +
     " && git checkout --detach FETCH_HEAD" +
     " && pnpm install && bash scripts/worktree-bootstrap.sh") as $setup
    | [ ($skipped | split(",") | .[] | select(length > 0) | split(":")[0]) ]
    | map(if . == "desktop" then
            { id: ., command:
              ($setup + " && cd apps/desktop && bundle install && DRAFTO_INTEST_ISSUE=" + $issue +
               " pnpm release:beta") }
          else
            { id: ., command:
              ($setup + " && cd apps/mobile && DRAFTO_INTEST_ISSUE=" + $issue + " pnpm release:beta:all") }
          end)' 2>/dev/null || echo "[]")

  skipped_json=$(jq -nc --arg skipped "$skipped" '
    [ ($skipped | split(",") | .[] | select(length > 0)
        | split(":") | { id: .[0], reason: (.[1:] | join(":")) }) ]' 2>/dev/null || echo "[]")

  if [[ -z "$lanes" ]]; then
    [[ -n "$skipped" ]] && logerr "Issue #$issue_num: no pre-merge beta lanes ($skipped)"
    jq -nc --argjson skipped "$skipped_json" --argjson manual "$manual" \
      '{ dispatched: [], skipped: $skipped, manualCommands: $manual }'
    return 0
  fi

  # PER-LANE idempotency. `intestBetaLanes` is the set of lanes CONFIRMED
  # STARTED for `intestBetaSha` — so a lane that never started, or that started
  # and later failed (see intest_check_lane_outcomes, which removes it), is
  # re-dispatched while a healthy sibling is left alone. A single shared SHA
  # used to suppress both: mobile succeeding hid a desktop failure entirely.
  local prior_lanes="" prior_attempts="" state_json="" want to_dispatch="" new_attempts="" new_lane_at=""
  local lane_attempt log_key reused_csv="" reused_json
  state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
  prior_sha=$(echo "$state_json" | jq -r '.intestBetaSha // ""' 2>/dev/null || echo "")
  prior_lanes=$(echo "$state_json" | jq -r '.intestBetaLanes // ""' 2>/dev/null || echo "")
  prior_attempts=$(echo "$state_json" | jq -r '.intestBetaAttempts // ""' 2>/dev/null || echo "")
  # Lanes kept from an earlier commit's build for this SHA (ADR-0081).
  if [[ "${FACTORY_INTEST_BETA_REUSE:-1}" == "1" ]]; then
    reused_csv=$(echo "$state_json" | jq -r '.intestBetaReused // ""' 2>/dev/null || echo "")
  fi
  # A different commit invalidates every prior lane AND its retry budget.
  if [[ -z "$sha" || "$prior_sha" != "$sha" ]]; then
    prior_lanes=""
    prior_attempts=""
    # …and decides, once, which lanes the new commit can reuse. A decision that
    # couldn't be recorded starts nothing: lanes started now would be filed
    # beside the previous head's record. The next tick decides again.
    if ! reused_csv=$(intest_beta_reuse_decide "$issue_num" "$sha" "$lanes" "$state_json"); then
      reused_json=$(intest_reused_json "$reused_csv" "$lanes")
      jq -nc --arg lanes "$lanes" --arg reused "$reused_csv" --argjson skipped "$skipped_json" \
        --argjson manual "$manual" --argjson reusedList "$reused_json" '
        { dispatched: [],
          skipped: ($skipped + [ $lanes | split(",")[] | select(length > 0)
                     | select(. as $l | ("," + $reused + ",") | contains("," + $l + ":") | not)
                     | { id: ., reason: "state-write-failed, retrying next tick" } ]),
          manualCommands: $manual, reused: $reusedList }'
      return 0
    fi
  elif [[ -n "$reused_csv" ]]; then
    # A reused build ages while its head waits, so it is re-checked each tick.
    reused_csv=$(intest_reused_drop_stale "$issue_num" "$reused_csv" "$state_json")
  fi
  reused_json=$(intest_reused_json "$reused_csv" "$lanes")

  for want in $(echo "$lanes" | tr ',' ' '); do
    [[ -n "$want" ]] || continue
    case ",$prior_lanes," in
      *",$want,"*) ;;                                   # already started for this SHA
      *) [[ ",$reused_csv," == *",$want:"* ]] \
           || to_dispatch="${to_dispatch:+$to_dispatch,}$want" ;;  # unless reused
    esac
  done

  if [[ -z "$to_dispatch" ]]; then
    logerr "Issue #$issue_num: beta lane(s) '$lanes' already dispatched for ${sha:0:12}${reused_csv:+ or reused ($reused_csv)}; nothing to do"
    # Report them as dispatched, not as an empty list: a scenario written on a
    # later tick would otherwise tell the tester to build locally when a beta
    # has in fact already shipped.
    jq -nc --arg lanes "$prior_lanes" --argjson skipped "$skipped_json" --argjson manual "$manual" \
      --argjson reused "$reused_json" '
      { dispatched: [ ($lanes | split(",") | .[] | select(length > 0) | { id: ., alreadyRunning: true }) ],
        skipped: $skipped, manualCommands: $manual, reused: $reused }'
    return 0
  fi
  [[ "$to_dispatch" == "$lanes" ]] \
    || logerr "Issue #$issue_num: re-dispatching only the missing lane(s) '$to_dispatch' (already started: '${prior_lanes:-none}'${reused_csv:+, reused: '$reused_csv'})"
  lanes="$to_dispatch"

  # Hosted-config gate (ADR-0065). Every beta dispatch comes through here: the
  # In Test promotion, Testing, and the In Test sweep, which also builds a new
  # head pushed while the card sits in In Test. Betas run against prod, so a
  # head whose config.toml additions prod lacks gets none. The lanes aren't
  # recorded as started, so a later tick dispatches them once the gate passes.
  # No manual build commands either: a local beta would hit the same gap.
  if ! hosted_config_gate_pr "$issue_num" "$pr_num" "$sha" "beta"; then
    logerr "Issue #$issue_num: hosted-config gate held pre-merge beta lane(s) '$lanes' at ${sha:0:12}"
    skipped_json=$(jq -nc --argjson skipped "$skipped_json" --arg lanes "$lanes" '
      $skipped + [ $lanes | split(",") | .[] | select(length > 0) | { id: ., reason: "hosted-config-hold" } ]' \
      2>/dev/null || echo "$skipped_json")
    jq -nc --argjson skipped "$skipped_json" --argjson reused "$reused_json" \
      '{ dispatched: [], skipped: $skipped, manualCommands: [], reused: $reused }'
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    logerr "DRY-RUN: would dispatch pre-merge beta lane(s) '$lanes' for #$issue_num at ${sha:0:12}"
    jq -nc --arg lanes "$lanes" --argjson skipped "$skipped_json" --argjson manual "$manual" \
      --argjson reused "$reused_json" '
      { dispatched: [ ($lanes | split(",") | .[] | select(length > 0) | { id: ., dryRun: true }) ],
        skipped: $skipped, manualCommands: $manual, reused: $reused }'
    return 0
  fi

  if [[ ",$lanes," == *",mobile,"* ]]; then
    mobile_root=$(ensure_beta_build_root mobile "$sha") || mobile_root=""
    [[ -n "$mobile_root" ]] || logerr "WARNING: mobile beta build root unavailable for #$issue_num"
  fi
  if [[ ",$lanes," == *",desktop,"* ]]; then
    desktop_root=$(ensure_beta_build_root desktop "$sha") || desktop_root=""
    [[ -n "$desktop_root" ]] || logerr "WARNING: desktop beta build root unavailable for #$issue_num"
  fi
  if [[ -z "${mobile_root:-}" && -z "${desktop_root:-}" ]]; then
    logerr "ERROR: no beta build root available for #$issue_num; skipping dispatch"
    jq -nc --argjson skipped "$skipped_json" --argjson manual "$manual" --argjson reused "$reused_json" \
      '{ dispatched: [], skipped: $skipped, manualCommands: $manual, reused: $reused }'
    return 0
  fi
  # dispatch-premerge resolves each lane's root: mobile from --repo-root, desktop
  # from --desktop-root (dependency-asserted). Only pass lanes whose root is ready.
  [[ -z "${mobile_root:-}" ]] && lanes=$(echo "$lanes" | sed -E 's/(^|,)mobile(,|$)/\1\2/; s/^,|,$//')
  [[ -z "${desktop_root:-}" ]] && lanes=$(echo "$lanes" | sed -E 's/(^|,)desktop(,|$)/\1\2/; s/^,|,$//')
  root_flags="--repo-root ${mobile_root:-$REPO_ROOT}"
  [[ -n "${desktop_root:-}" ]] && root_flags="$root_flags --desktop-root $desktop_root"

  # One dispatch = one attempt number, and the artefact path carries it. All
  # lanes in a single dispatch share a key; that is fine because a lane is only
  # ever re-dispatched alone, after being dropped from the confirmed set.
  lane_attempt=0
  for want in $(echo "$to_dispatch" | tr ',' ' '); do
    [[ -n "$want" ]] || continue
    local n; n=$(lane_attempt_of "$prior_attempts" "$want")
    [[ "$n" -gt "$lane_attempt" ]] && lane_attempt="$n"
  done
  lane_attempt=$((lane_attempt + 1))
  log_key="${issue_num}-${sha:0:12}-a${lane_attempt}"

  # shellcheck disable=SC2086 # root_flags is a deliberately word-split flag list
  dispatch_json=$(node "$SCRIPT_DIR/lib/dispatch-release.mjs" dispatch-premerge \
    --platforms "$lanes" --only "$lanes" $root_flags \
    --issue "$issue_num" --pr "$pr_num" --sha "$sha" \
    --log-dir "$LOG_DIR" --log-key "$log_key" 2>>"$LOG_FILE" || echo "")
  # Only lanes whose process the OS CONFIRMED started land in .dispatched; a
  # lane that could not start is in .failed and must not suppress its retry.
  dispatched=$(echo "$dispatch_json" | jq -r '[.dispatched[]?.id] | join(", ")' 2>/dev/null || echo "")
  local lane_failed confirmed_csv merged_lanes
  lane_failed=$(echo "$dispatch_json" | jq -r '[.failed[]?.id] | join(", ")' 2>/dev/null || echo "")
  if [[ -n "$lane_failed" ]]; then
    logerr "WARNING: Issue #$issue_num: beta lane(s) failed to start: $(echo "$dispatch_json" | jq -r '[.failed[]? | "\(.id) (\(.reason)) log=\(.logPath // "?")"] | join("; ")' 2>/dev/null)"
  fi
  if [[ -n "$dispatched" ]]; then
    # Log pid + per-lane log path so a lane that dies later is traceable; its
    # exit code lands in <log>.exit and intest_check_lane_outcomes reads it.
    logerr "Issue #$issue_num: dispatched pre-merge beta lane(s): $dispatched at ${sha:0:12} — $(echo "$dispatch_json" | jq -r '[.dispatched[]? | "\(.id) pid=\(.pid // "?") log=\(.logPath // "?")"] | join("; ")' 2>/dev/null)"
    # Union with lanes already confirmed for this SHA, so re-dispatching one
    # missing lane doesn't drop the sibling that is already building.
    confirmed_csv=$(echo "$dispatch_json" | jq -r '[.dispatched[]?.id] | join(",")' 2>/dev/null || echo "")
    # Mark each root busy for the lane's lifetime so a concurrent card (or the
    # post-merge lane) can't reset the tree out from under a running build.
    while IFS=$'\t' read -r lid lpid; do
      [[ -n "$lid" ]] && claim_beta_build_root "$lid" "$lpid"
    done < <(echo "$dispatch_json" | jq -r '.dispatched[]? | "\(.id)\t\(.pid // "")"' 2>/dev/null || true)
    merged_lanes=$(printf '%s\n%s\n' "${prior_lanes//,/$'\n'}" "${confirmed_csv//,/$'\n'}" \
      | grep -v '^$' | sort -u | paste -sd, -)
    new_attempts="$prior_attempts"
    for want in $(echo "$confirmed_csv" | tr ',' ' '); do
      [[ -n "$want" ]] || continue
      new_attempts=$(lane_attempt_set "$new_attempts" "$want" "$lane_attempt")
    done
    # Per-lane start time, for the FACTORY_LANE_MAX_MIN cap. Only the lanes
    # started NOW are stamped; a sibling still building keeps its own clock.
    new_lane_at=$(echo "$state_json" | jq -r '.intestBetaLaneAt // ""' 2>/dev/null || echo "")
    for want in $(echo "$confirmed_csv" | tr ',' ' '); do
      [[ -n "$want" ]] || continue
      new_lane_at=$(lane_attempt_set "$new_lane_at" "$want" "$(date +%s)")
    done
    # One load-modify-save, so the SHA never lands without its lanes, budget
    # and reuse record (ADR-0081): intestBetaReused is rewritten with it, so a
    # value left by an earlier commit, or by reuse before
    # FACTORY_INTEST_BETA_REUSE was turned off, is never read for this one.
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-fields "$issue_num" \
      intestBetaReused "$reused_csv" \
      intestBetaSha "$sha" \
      intestBetaAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      intestBetaLanes "$merged_lanes" \
      intestBetaAttempts "$new_attempts" \
      intestBetaLaneAt "$new_lane_at" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 \
      || logerr "WARNING: Issue #$issue_num: couldn't record the beta lane(s) started at ${sha:0:12}; the next tick may start them again"
  else
    # Nothing started — deliberately record NO SHA, so the next tick retries.
    logerr "WARNING: pre-merge beta dispatch started no lanes for #$issue_num; leaving retry armed"
  fi
  # ensure_beta_build_root locked each prepared root with THIS process's pid.
  # A lane that started has taken its lock over (claim above); drop any lock
  # still ours — a lane refused or unable to start — so the nightly support
  # runner isn't locked out of the root for the rest of this tick.
  [[ -n "${mobile_root:-}" ]] && release_beta_build_root mobile
  [[ -n "${desktop_root:-}" ]] && release_beta_build_root desktop
  # Merge bash-side skips (gate) with node-side refusals (e.g. the desktop deps check).
  jq -nc --argjson d "$(echo "${dispatch_json:-{\}}" | jq -c '.dispatched // []' 2>/dev/null || echo '[]')" \
    --argjson gateSkipped "$skipped_json" \
    --argjson laneSkipped "$(echo "${dispatch_json:-{\}}" | jq -c '(.skipped // []) + [ (.failed // [])[] | { id: .id, reason: ("failed to start: " + .reason) } ]' 2>/dev/null || echo '[]')" \
    --argjson manual "$manual" --argjson reused "$reused_json" \
    '{ dispatched: $d, skipped: ($gateSkipped + $laneSkipped), manualCommands: $manual, reused: $reused }'
}

# Deterministic In Test comment. Used when the scenario writer times out, is
# blocked, or posts nothing — the card is already In Test by then, so the
# reporter must still get something usable. Platform-aware for the same reason
# the model's version is: a Vercel link on a native-only PR tests nothing.
# $1 issue, $2 pr-num, $3 preview URL, $4 advisory, $5 head sha, $6 platforms JSON,
# $7 betaDispatch JSON (optional), $8 CodeRabbit coverage note (optional).
# INTEST_STAGE=testing (set by the Testing-entry hand-off, ADR-0053) swaps the
# title for the "verifying now" one; the markers stay the same.
intest_fallback_comment() {
  local issue_num="$1" pr_num="$2" preview_url="$3" advisory="$4" head_sha="$5" platforms="$6"
  local beta="${7:-}" cr_note="${8:-}"
  local web mobile desktop dispatched desktop_skip build_note="" advisory_note=""
  local title="🏭 **Ready to test — In Test.**" stage_note="" mobile_reused desktop_reused
  if [[ "${INTEST_STAGE:-intest}" == "testing" ]]; then
    title="🏭 **Test scenario — verifying now (Testing).**"
    stage_note=" The factory is running its own checks on it first; the card moves to \
**In Test** with a verification report when they finish (evidence, not a gate)."
    # The device lane holds the card until its runs are over (ADR-0113).
    if [[ "$(verify_device_lane_applies testing "$platforms" 2>/dev/null)" == "true" ]]; then
      stage_note=" The factory is running its own checks on it first, including the \
Android emulator and iOS simulator runs; the card moves to **In Test** with a verification \
report only after those runs finish, which takes about 1–2 hours for a mobile change \
because the beta builds come first, or once the factory's device time limit is reached \
(5 hours by default), where it stops runs that haven't finished (evidence, not a gate)."
    fi
  fi
  web=$(echo "$platforms" | jq -r '.web // false' 2>/dev/null || echo "false")
  mobile=$(echo "$platforms" | jq -r '.mobile // false' 2>/dev/null || echo "false")
  desktop=$(echo "$platforms" | jq -r '.desktop // false' 2>/dev/null || echo "false")
  dispatched=$(echo "${beta:-{\}}" | jq -r '[.dispatched[]?.id] | join(",")' 2>/dev/null || echo "")
  # A lane kept from an earlier commit's build (ADR-0081) gets one line naming
  # that build, "" otherwise. The build numbers come from intest_reused_builds.
  # Mobile adds the Android caveat (Play serves only its newest upload). The
  # words match reusedBetaNote in factory-bundle.mjs.
  local reused_jq='first(.reused[]? | select(.id == $lane)) as $r
    | (($r.fromSha // "") | .[0:12]) as $s
    | ([ $r.builds[]? | (if $lane == "mobile" then (({ ios: "iOS", android: "Android" }[.platform] // .platform) + " ") else "" end)
         + "build " + .build ] | join(" / ")) as $b
    | "No " + (if $lane == "mobile" then "mobile" else "macOS" end) + " change since "
      + (if $b == "" then "the beta built from `" + $s + "`" else $b + " (`" + $s + "`)" end)
      + "; keep testing that build."
      + (if $b == "" then " An earlier comment on this issue gives its build number." else "" end)
      + (if $lane == "mobile" then
          " Android: Play\u0027s internal track serves only its newest upload, so check that the installed build number is "
          + (first($r.builds[]? | select(.platform == "android") | .build) // "the one an earlier comment gives")
          + ". If Play shows a newer build, this card\u0027s Android build is no longer installable from Play;"
          + " test iOS from TestFlight and ask in a comment for the Android build."
        else "" end)'
  mobile_reused=$(echo "${beta:-{\}}" | jq -r --arg lane mobile "$reused_jq" 2>/dev/null || echo "")
  desktop_reused=$(echo "${beta:-{\}}" | jq -r --arg lane desktop "$reused_jq" 2>/dev/null || echo "")
  if [[ "$web" == "true" && -n "$preview_url" ]]; then
    build_note="$build_note
- **Web** — Vercel preview: $preview_url"
  fi
  if [[ "$mobile" == "true" ]]; then
    if [[ ",$dispatched," == *",mobile,"* ]]; then
      build_note="$build_note
- **iOS / Android** — beta builds are building now from PR #$pr_num${head_sha:+ (\`${head_sha:0:12}\`)}; you'll get a follow-up comment with each build number (~20-40 min)."
    elif [[ -n "$mobile_reused" ]]; then
      build_note="$build_note
- **iOS / Android** — $mobile_reused"
    else
      build_note="$build_note
- **iOS / Android** — run the branch locally: worktree \`factory/issue-$issue_num\`, \`pnpm install\`, \`bash scripts/worktree-bootstrap.sh\`, then a debug build on a simulator or emulator as in [Mobile debug builds](https://github.com/JakubAnderwald/drafto/blob/main/docs/architecture/testing.md#mobile-debug-builds). Not \`pnpm ios\`: it fails under Xcode 27."
    fi
  fi
  if [[ "$desktop" == "true" ]]; then
    if [[ ",$dispatched," == *",desktop,"* ]]; then
      build_note="$build_note
- **macOS** — a TestFlight build is building now from PR #$pr_num${head_sha:+ (\`${head_sha:0:12}\`)}; you'll get a follow-up comment with the build number (~20-40 min)."
    elif [[ -n "$desktop_reused" ]]; then
      build_note="$build_note
- **macOS** — $desktop_reused"
    else
      # The gate's reason (FACTORY_INTEST_BETA=0, phase-B, low-disk-…, …) tells
      # the operator which switch to flip; there's more than one.
      desktop_skip=$(echo "${beta:-{\}}" | jq -r '[.skipped[]? | select(.id == "desktop") | .reason] | first // empty' 2>/dev/null || echo "")
      build_note="$build_note
- **macOS** — no TestFlight build was dispatched for this PR${desktop_skip:+ (\`$desktop_skip\`)}. To test it on macOS, ask the operator for a pre-merge beta ([Pre-merge beta dispatch (In Test)](https://github.com/JakubAnderwald/drafto/blob/main/docs/operations/factory-runbook.md#pre-merge-beta-dispatch-in-test) lists the switches), or build one yourself from a worktree of \`factory/issue-$issue_num\`: \`pnpm install\`, \`bash scripts/worktree-bootstrap.sh\`, then \`cd apps/desktop && bundle install && DRAFTO_INTEST_ISSUE=$issue_num pnpm release:beta\` (the variable keeps the lane from tagging the unmerged commit as a release). Don't \`git checkout\` the branch in \`${PRIMARY_CHECKOUT_ROOT:-/Users/jakub/code/drafto}\` (the operator's working tree), and **never** build in a factory build root: the factory hard-resets those."
    fi
  fi
  [[ -n "$advisory" ]] && advisory_note="

⚠️ Advisory (non-required) checks are not green: $advisory. They don't block the merge, but are worth a glance before Approving."
  # The CodeRabbit lane's coverage note (ADR-0036) arrives as its own argument,
  # never inside $advisory: it is not a check, so it gets its own line and its
  # own wording instead of being listed among the reds.
  if [[ -n "$cr_note" ]]; then
    advisory_note="$advisory_note

ℹ️ $cr_note — not a failing check: this commit may have had no automated CodeRabbit review, so it deserves a closer look before Approving."
  fi
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "$title

CI is green on PR #$pr_num${head_sha:+ (\`${head_sha:0:12}\`)}.$stage_note An automated test \
scenario couldn't be generated this time — work from the PR diff.

How to get a build:$build_note

Then drag the card to **Approved** to merge and ship, or comment what you want \
changed and the factory revises on the same branch.$advisory_note

<!-- drafto-factory-in-test -->
<!-- drafto-factory-test-scenario -->
<!-- drafto-factory-scenario-fallback -->
<!-- drafto-factory-scenario-sha:$head_sha -->" >>"$LOG_FILE" 2>&1 || true
}

# Record the head SHA the last In Test comment was written for. EVERY path that
# posts a comment must call this: the watch refresh re-fires the hand-off
# whenever intestCommentSha != headRefOid, so a path that posts and returns
# without recording would re-post the same comment every 5-minute tick.
intest_record_comment_sha() {
  local issue_num="$1" head_sha="${2:-}"
  [[ -n "$head_sha" ]] || return 0
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
    intestCommentSha "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# scenario_comment_state <comments-json> <head-sha> — what the issue holds for
# exactly <head-sha>: "scenario" (the factory's own, with that full-SHA
# marker; factory-bundle.mjs's selectScenarioComment), "fallback" (only the
# deterministic fallback), "none", or "unknown" when it can't be read.
# Arguments travel in the environment, as in verify_scenario_file. Stdout is
# the value.
scenario_comment_state() {
  local out
  out=$(printf '%s' "$1" \
    | SCENARIO_BUNDLE_LIB="$SCRIPT_DIR/lib/factory-bundle.mjs" SCENARIO_HEAD_SHA="$2" node -e '
        let buf = "";
        process.stdin.on("data", (d) => { buf += d; });
        process.stdin.on("end", async () => {
          const { scenarioCommentState } = await import(process.env.SCENARIO_BUNDLE_LIB);
          process.stdout.write(scenarioCommentState(JSON.parse(buf || "[]"), process.env.SCENARIO_HEAD_SHA));
        });' 2>>"$LOG_FILE") || out=""
  case "$out" in
    scenario|fallback|none) printf '%s\n' "$out" ;;
    *) printf 'unknown\n' ;;
  esac
}

# scenario_diff_store <issue> <head-sha> <pr-diff> <platforms> — keep this
# run's PR diff and the platforms the scenario is written for, so the next
# head's run can send only what changed since (ADR-0082):
# $SCENARIO_DIFF_DIR/<issue>-<sha12>.diff and .json (factory-bundle.mjs's
# scenarioDiffBase reads the same names). Mode 600, like every log. Best
# effort: a file that isn't written only means a full run next time.
scenario_diff_store() {
  local issue_num="$1" head_sha="$2" diff="$3" platforms="$4" base
  [[ -n "$diff" && "$head_sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  mkdir -p "$SCENARIO_DIFF_DIR" 2>>"$LOG_FILE" || return 0
  base="$SCENARIO_DIFF_DIR/$issue_num-${head_sha:0:12}"
  # The diff first, the .json last: the reader wants both, so a run killed
  # half way leaves nothing it would trust.
  rm -f "$base.json"
  if ! ( umask 077 && printf '%s\n' "$diff" >"$base.diff" \
      && jq -n --arg sha "$head_sha" --argjson platforms "$platforms" \
        '{headSha: $sha, platforms: $platforms}' >"$base.json.tmp" \
      && chmod 600 "$base.diff" "$base.json.tmp" && mv -f "$base.json.tmp" "$base.json" ) 2>>"$LOG_FILE"; then
    rm -f "$base.diff" "$base.json" "$base.json.tmp"
    logerr "WARNING: couldn't store #$issue_num's PR diff for ${head_sha:0:12}; its next scenario runs in full"
  fi
  return 0
}

# scenario_diff_prune <issue> [<keep-sha>] — remove the issue's stored PR
# diffs, except <keep-sha>'s when given: a new scenario only ever builds on
# the newest one.
scenario_diff_prune() {
  local issue_num="$1" keep="${2:-}" f
  [[ "$issue_num" =~ ^[0-9]+$ && -d "$SCENARIO_DIFF_DIR" ]] || return 0
  for f in "$SCENARIO_DIFF_DIR/$issue_num-"*; do
    [[ -e "$f" ]] || continue
    if [[ -n "$keep" && "$(basename "$f")" == "$issue_num-${keep:0:12}."* ]]; then
      continue
    fi
    rm -f "$f"
  done
  return 0
}

# In Test hand-off: write the human test scenario for a card that just reached
# In Test (or whose head SHA changed since the last one) and post it as the
# In Test comment.
#
# The card is ALREADY In Test when this runs — this is commentary, not a state
# transition, so every failure path here degrades to the deterministic fallback
# comment and NEVER bumps the retry budget or blocks the card. A card whose
# scenario failed is still a green, testable card.
#
# $1 issue, $2 pr-num, $3 pr obj, $4 preview URL, $5 advisory, $6 head sha,
# $7 changed files, $8 platforms JSON.
intest_handoff() {
  local issue_num="$1" pr_num="$2" pr_obj="$3" preview_url="$4" advisory="$5"
  local head_sha="$6" diff_files="$7" platforms="$8"
  # $9: the betaDispatch JSON from intest_dispatch_betas. Passed IN rather than
  # computed here, so a dispatch blocked by a transient condition can be retried
  # on a later tick without also rewriting the scenario. See the sweep.
  local beta_json="${9:-}"
  # ${10}: the CodeRabbit lane's one-line coverage note for $head_sha (ADR-0036),
  # "" when there is none. Its own argument, never folded into $advisory: it is
  # not a failing check, and both the scenario writer (bundle.crCoverageNote) and
  # the fallback comment render it apart from the reds.
  local cr_note="${10:-}"
  # Default here rather than in the expansion: a `}` inside ${..:-..} has to be
  # escaped, and the escape leaks a literal backslash into the value — which
  # produced INVALID JSON for the designated fallback payload.
  [[ -n "$beta_json" ]] || beta_json='{"dispatched":[],"skipped":[],"manualCommands":[]}'
  local issue_record comments_json plan_json pr_diff bundle claude_input
  local out_file start_iso exit_code=0 summary_line action
  local scenario_cfg="null" rounds=0 next_rounds="" diff_mode="full" mode_reason=""
  local comments_after posted

  if [[ ! -f "$INTEST_PROMPT_FILE" ]]; then
    log "WARNING: In Test prompt missing ($INTEST_PROMPT_FILE); posting fallback comment"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      intest_fallback_comment "$issue_num" "$pr_num" "$preview_url" "$advisory" "$head_sha" "$platforms" "${beta_json:-}" "$cr_note"
      intest_record_comment_sha "$issue_num" "$head_sha"
    fi
    return 0
  fi
  if ! issue_record=$(fetch_issue_record "$issue_num"); then
    log "WARNING: fetch_issue_record failed for #$issue_num (In Test hand-off); posting fallback"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      intest_fallback_comment "$issue_num" "$pr_num" "$preview_url" "$advisory" "$head_sha" "$platforms" "${beta_json:-}" "$cr_note"
      intest_record_comment_sha "$issue_num" "$head_sha"
    fi
    return 0
  fi
  comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE" || echo "[]")
  [[ -n "$comments_json" ]] || comments_json="[]"

  # A real scenario for exactly this head is already on the issue (a card
  # handed back to In Review without a new commit comes through the In Test
  # promotion again): nothing to write, so don't start a session only for the
  # model to noop (ADR-0082). Only the factory's own comment with this full
  # SHA counts, never the fallback, so a head that got only the fallback is
  # still retried.
  if [[ "$(scenario_comment_state "$comments_json" "$head_sha")" == "scenario" ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: #$issue_num already has a test scenario for ${head_sha:0:12}; would not invoke the writer"
      return 0
    fi
    log "Issue #$issue_num: a test scenario for ${head_sha:0:12} is already posted; not invoking the writer"
    intest_record_comment_sha "$issue_num" "$head_sha"
    return 0
  fi

  plan_json=$(extract_plan_comment "$comments_json")
  [[ -n "$plan_json" ]] || plan_json="null"

  [[ -n "$beta_json" ]] || beta_json='{"dispatched":[],"skipped":[],"manualCommands":[]}'
  # A reused beta (ADR-0081) is reported with the build numbers its lane posted.
  beta_json=$(intest_reused_builds "$beta_json" "$comments_json")
  # The diff is the scenario's ground truth. An empty one still produces a
  # usable (if thinner) scenario, so a failure here is not fatal.
  pr_diff=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto 2>>"$LOG_FILE" || echo "")

  # Incremental rewrite (ADR-0082): keep this head's diff for the next head's
  # run, and let factory-bundle.mjs choose between the whole diff and only
  # what changed since the latest scenario. Off (or extracted without its
  # globals, as in the tests) it is the full mode, as before.
  #
  # `gh pr diff` reads whatever the PR head is when it runs, so the head is
  # read again after it: a diff is kept, or compared, only when that head is
  # still <head_sha>. A head that moved, or can't be read, means full mode and
  # nothing stored, never a newer head's diff filed under this one's SHA.
  local diff_head=""
  if [[ "${FACTORY_SCENARIO_INCREMENTAL:-0}" == "1" && -n "${SCENARIO_DIFF_DIR:-}" && -n "$pr_diff" ]]; then
    diff_head=$(pr_head_oid "$pr_num")
    if [[ "$diff_head" != "$head_sha" ]]; then
      log "Issue #$issue_num: PR #$pr_num's head is ${diff_head:-unreadable} after reading its diff, not $head_sha; not keeping the diff (full mode)"
    else
      [[ "$DRY_RUN" -eq 1 ]] || scenario_diff_store "$issue_num" "$head_sha" "$pr_diff" "$platforms"
      rounds=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.intestScenarioRounds // ""' 2>/dev/null || echo "")
      [[ "$rounds" =~ ^[0-9]+$ ]] || rounds=0
      scenario_cfg=$(jq -cn --arg dir "$SCENARIO_DIFF_DIR" --argjson rounds "$rounds" \
        --argjson maxLines "$FACTORY_SCENARIO_DELTA_MAX_LINES" --argjson fullEvery "$FACTORY_SCENARIO_FULL_EVERY" \
        '{enabled: true, rounds: $rounds, maxLines: $maxLines, fullEvery: $fullEvery, diffDir: $dir}' \
        2>>"$LOG_FILE") || scenario_cfg="null"
      [[ -n "$scenario_cfg" ]] || scenario_cfg="null"
    fi
  fi

  if ! bundle=$(build_intest_bundle "$issue_record" "$plan_json" "$pr_obj" "$pr_diff" \
      "$diff_files" "$platforms" "$preview_url" "$advisory" "$beta_json" \
      "$head_sha" "$comments_json" "$cr_note" "$scenario_cfg"); then
    log "ERROR: build_intest_bundle failed for #$issue_num; posting fallback"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      intest_fallback_comment "$issue_num" "$pr_num" "$preview_url" "$advisory" "$head_sha" "$platforms" "${beta_json:-}" "$cr_note"
      intest_record_comment_sha "$issue_num" "$head_sha"
    fi
    return 0
  fi
  diff_mode=$(jq -r '.prDiffMode // "full"' <<<"$bundle" 2>/dev/null || echo "full")
  mode_reason=$(jq -r '.prDiffModeReason // ""' <<<"$bundle" 2>/dev/null || echo "")

  if [[ "$DRY_RUN" -eq 1 ]]; then
    # Bundles carry the issue body + comments (PII): stdout only, never the log.
    log "DRY-RUN: In Test bundle for #$issue_num (printed to stdout only); would post a scenario comment"
    echo "$bundle"
    return 0
  fi

  log "Issue #$issue_num: scenario for ${head_sha:0:12} in $diff_mode mode${mode_reason:+ ($mode_reason)}"
  claude_input=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
    "$(cat "$INTEST_PROMPT_FILE")" "$bundle")
  # FACTORY_INTEST_MODEL when set, FACTORY_MODEL otherwise (ADR-0080, ADR-0101).
  local intest_model="${FACTORY_INTEST_MODEL:-${FACTORY_MODEL:-opus[1m]}}"
  log "Invoking claude for #$issue_num (In Test scenario, cap ${INTEST_TIMEOUT_SEC}s, effort=$FACTORY_PLAN_EFFORT, model=$intest_model)"
  out_file=$(mktemp -t factory-agent-intest.XXXXXX)
  start_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  # Read-only stage: runs in the factory checkout on main, no worktree, no slot.
  ( cd "$REPO_ROOT" && CLAUDE_CALL_TIMEOUT_SEC="$INTEST_TIMEOUT_SEC" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$claude_input" --dangerously-skip-permissions --effort "$FACTORY_PLAN_EFFORT" --no-chrome --strict-mcp-config --model "$intest_model" ) \
      >"$out_file" 2>>"$LOG_FILE" || exit_code=$?

  if [[ $exit_code -ne 0 ]]; then
    [[ $exit_code -eq 124 ]] && log "WARNING: claude timed out writing the In Test scenario for #$issue_num" \
      || log "ERROR: claude exited $exit_code writing the In Test scenario for #$issue_num"
    cat "$out_file" >>"$LOG_FILE" 2>/dev/null || true
    # A session limit is worth pausing the whole factory for; anything else goes
    # to the check below. Either way the retry budget is untouched — this is
    # commentary.
    if [[ $exit_code -ne 124 ]] && check_session_limit "$REPO_ROOT" "$start_iso"; then
      rm -f "$out_file"
      intest_fallback_comment "$issue_num" "$pr_num" "$preview_url" "$advisory" "$head_sha" "$platforms" "${beta_json:-}" "$cr_note"
      intest_record_comment_sha "$issue_num" "$head_sha"
      pause_for_session_limit
      return 0
    fi
    # A run that timed out or failed may have posted its scenario before it
    # died: the check below decides, as for a clean exit, so a posted one
    # gets no fallback on top and still counts its round.
    action="exit-$exit_code"
  else
    cat "$out_file" >>"$LOG_FILE"
    followup_file_from_output "$issue_num" "$([[ "${INTEST_STAGE:-intest}" == testing ]] && echo testing || echo intest)" "$out_file"
    summary_line=$(grep -E '^issue=[0-9]+ action=[a-z]+ comment=[^ ]+$' "$out_file" | tail -1 || true)
    action=$(echo "${summary_line:-}" | sed -E 's/.*action=([^ ]+).*/\1/')
  fi
  rm -f "$out_file"

  # Trust the comment, not the directive line or the exit code: a scenario for
  # exactly this head either exists or it doesn't. A model that claims `commented` without
  # posting still gets a fallback, and one that posted without emitting a
  # parseable line doesn't get a duplicate. Only the full-SHA marker counts:
  # every older scenario carries the plain test-scenario marker too, so
  # matching that let a silent run leave the card with no scenario for its head.
  if ! comments_after=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || [[ -z "$comments_after" ]]; then
    posted="unknown"
  else
    posted=$(scenario_comment_state "$comments_after" "$head_sha")
  fi
  case "$posted" in
    scenario)
      log "Issue #$issue_num: test scenario posted (action=${action:-unknown}, $diff_mode mode)"
      # Count delta rounds since the last full one (FACTORY_SCENARIO_FULL_EVERY),
      # and keep only this head's stored diff: the next run builds on it.
      if [[ "$scenario_cfg" != "null" ]]; then
        [[ "$diff_mode" == "delta" ]] && next_rounds=$((rounds + 1))
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
          intestScenarioRounds "$next_rounds" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        scenario_diff_prune "$issue_num" "$head_sha"
      fi
      ;;
    fallback)
      log "Issue #$issue_num: no test scenario for ${head_sha:0:12} (action=${action:-none}); its fallback comment is already posted"
      ;;
    unknown)
      # Fail closed, as issue_has_marker does: a duplicate comment is worse
      # than a late fallback. Nor is the head recorded as handled: the In Test
      # sweep then looks again on its next tick, and either finds the scenario
      # (and records it without starting the writer) or writes one.
      log "WARNING: couldn't read #$issue_num's comments after the scenario run (action=${action:-none}); not posting a fallback, and leaving ${head_sha:0:12} unrecorded so the next tick looks again"
      return 0
      ;;
    *)
      log "Issue #$issue_num: no test scenario for ${head_sha:0:12} found (action=${action:-none}); posting fallback"
      intest_fallback_comment "$issue_num" "$pr_num" "$preview_url" "$advisory" "$head_sha" "$platforms" "${beta_json:-}" "$cr_note"
      ;;
  esac
  intest_record_comment_sha "$issue_num" "$head_sha"
  return 0
}

# ── Browser runner (ADR-0051) ─────────────────────────────────────────────
# One locked-down Claude-in-Chrome session per call, driving the Mac mini's own
# Chrome profile (the operator's real sign-ins). Locked down because of that
# profile: dontAsk mode with no built-in tools (no Bash, no files, no gh, no
# subagents), and a guard hook (scripts/lib/browser-guard.mjs) that pins the
# browser device, keeps the session to its own tabs and denies any URL off the
# run's exact target origin. The runner can only print; bash scans that output
# for secrets and does any posting itself.

browser_kind_enabled() {
  [[ "$FACTORY_BROWSER" == "1" ]] || return 1
  [[ ",$FACTORY_BROWSER_KINDS," == *",$1,"* ]]
}

# preview_url_for_sha <sha> — the per-commit Vercel preview URL, from the GitHub
# Deployments API. Not the PR-comment scrape the In Test hand-off uses: that
# accepts any comment whose author matches /vercel/ and returns the branch
# alias, which is fine for a link a person clicks but not for the one origin an
# unattended browser is allowed to open. Prints nothing and fails when there is
# no successful vercel[bot] deployment for exactly this commit yet (1), or when
# GitHub couldn't be asked (2): the verify lane's preview wait counts only the
# first.
preview_url_for_sha() {
  local sha="$1" dep_id url
  dep_id=$(gh api "repos/JakubAnderwald/drafto/deployments?sha=$sha&environment=Preview" \
    --jq '[.[] | select(.creator.login == "vercel[bot]")][0].id // empty' 2>>"$LOG_FILE") || return 2
  [[ "$dep_id" =~ ^[0-9]+$ ]] || return 1
  url=$(gh api "repos/JakubAnderwald/drafto/deployments/$dep_id/statuses" \
    --jq '[.[] | select(.state == "success")][0].environment_url // empty' 2>>"$LOG_FILE") || return 2
  url="${url%/}"
  [[ "$url" =~ ^https://drafto-[a-z0-9-]+-jakubanderwalds-projects\.vercel\.app$ ]] || return 1
  printf '%s\n' "$url"
}

# head_has_signin_route <sha> — does this commit have the preview sign-in route?
# 0 yes; 1 no (GitHub answered 404 for the file at that ref); 2 couldn't tell.
# Callers fail open on 2: a GitHub hiccup must not quietly drop a browser run
# that would have worked.
head_has_signin_route() {
  local err
  # The factory runs main, so the route is in this checkout. If it isn't, the
  # path is out of date (the route moved), and every branch would look stale.
  if [[ ! -f "$REPO_ROOT/$FACTORY_SIGNIN_ROUTE_PATH" ]]; then
    log "WARNING: $FACTORY_SIGNIN_ROUTE_PATH isn't in $REPO_ROOT; skipping the stale-branch check until FACTORY_SIGNIN_ROUTE_PATH is fixed"
    return 2
  fi
  if err=$(gh api "repos/JakubAnderwald/drafto/contents/$FACTORY_SIGNIN_ROUTE_PATH?ref=$1" --silent 2>&1 >/dev/null); then
    return 0
  fi
  # An unknown or not-yet-replicated SHA is a 404 too ("No commit found for the
  # ref"), but it says nothing about the file.
  [[ "$err" == *"HTTP 404"* && "$err" != *"No commit found"* ]] && return 1
  printf '%s\n' "$err" >>"$LOG_FILE"
  return 2
}

# Feed one runner outcome to the soft health tracker (browser-health.mjs). It
# emails the operator after repeated bad outcomes and on recovery, and turns the
# runner off on guard-not-loaded. It never pauses the factory, and a failure
# here never fails the tick.
browser_record_result() {
  node "$SCRIPT_DIR/lib/browser-health.mjs" record --state-file "$STATE_FILE" \
    --result "$1" --to "$ADMIN_EMAIL" --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
    >>"$LOG_FILE" 2>&1 || true
}

# browser_signin_release — give back the preview sign-in lease browser_run took
# when it minted (BROWSER_SIGNIN_LEASE_OWNER), once the runner is done with its
# link. Owner-checked in browser-signin.mjs: a lease that expired during the
# run and was taken over by the shell lane is left alone. Never fails.
browser_signin_release() {
  if [[ -n "${BROWSER_ADMIN_LEASE_OWNER:-}" ]]; then
    node "$SCRIPT_DIR/lib/browser-signin.mjs" release --lease-file "${ADMIN_SIGNIN_LEASE_FILE:-$LOG_DIR/factory-signin-admin.lease}" \
      --owner "$BROWSER_ADMIN_LEASE_OWNER" >>"$LOG_FILE" 2>&1 || true
    BROWSER_ADMIN_LEASE_OWNER=""
  fi
  [[ -n "${BROWSER_SIGNIN_LEASE_OWNER:-}" ]] || return 0
  node "$SCRIPT_DIR/lib/browser-signin.mjs" release --lease-file "$SIGNIN_LEASE_FILE" \
    --owner "$BROWSER_SIGNIN_LEASE_OWNER" >>"$LOG_FILE" 2>&1 || true
  BROWSER_SIGNIN_LEASE_OWNER=""
  return 0
}

# browser_capabilities_cleanup <run-dir> — once the runner is done (or never
# started): removes the run's generated fixtures (up to 100 MB) and the
# dev-inspect wrapper and its private config (ADR-0073). The guard config and
# evidence stay for the report. Never fails.
browser_capabilities_cleanup() {
  local run_dir="$1"
  [[ -n "$run_dir" && -d "$run_dir" ]] || return 0
  rm -rf "$run_dir/fixtures" "$run_dir/private" "$run_dir/bin" 2>/dev/null || true
  return 0
}

# browser_admin_link <kind> <issue> <sha> <target> <bundle-json>
# Sets BROWSER_ADMIN_BUNDLE to the bundle, with .adminAccount = {email,
# signInUrl} when the run may do admin steps (ADR-0073): FACTORY_BROWSER_ADMIN=1,
# an intest or verify run, a scenario with a step marked `(admin)`, and a
# usable admin account file. Called directly, never in $(…): it records the
# admin lease's owner (BROWSER_ADMIN_LEASE_OWNER) for browser_signin_release
# and cleanup() to give back, which a subshell would lose. Anything short of a
# link leaves the bundle unchanged and the runner SKIPs the admin steps: an
# admin link is never worth failing the run for.
browser_admin_link() {
  local kind="$1" issue_num="$2" head_sha="$3" target="$4" bundle="$5" link email owner rc=0
  BROWSER_ADMIN_BUNDLE="$bundle"
  if [[ "${FACTORY_BROWSER_ADMIN:-0}" != 1 || "$kind" == plan ]] \
      || [[ "$(echo "$bundle" | jq -r '.hasAdminSteps // false')" != true ]]; then
    return 0
  fi
  owner="browser-admin:$kind:$issue_num:${head_sha:0:12}"
  link=$(node "$SCRIPT_DIR/lib/browser-signin.mjs" mint --account admin \
      --key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --account-file "${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE:-}" \
      --origin "$target" --lease-file "${ADMIN_SIGNIN_LEASE_FILE:-$LOG_DIR/factory-signin-admin.lease}" --owner "$owner" \
      --hold-sec "$FACTORY_SIGNIN_LEASE_SEC" 2>>"$LOG_FILE") || rc=$?
  # Exit 0 means the lease is held: from here, it's ours to give back.
  [[ "$rc" -ne 0 ]] || BROWSER_ADMIN_LEASE_OWNER="$owner"
  if [[ "$rc" -ne 0 || "$link" != https://* ]]; then
    log "Issue #$issue_num: no admin sign-in link for this run (mint exit $rc); its admin steps will be SKIP"
    return 0
  fi
  email=$(node "$SCRIPT_DIR/lib/browser-report.mjs" admin-email \
    --account-file "${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE:-}" 2>>"$LOG_FILE") || email=""
  BROWSER_ADMIN_BUNDLE=$(echo "$bundle" | jq --arg e "$email" --arg u "$link" \
    '.adminAccount = {email: $e, signInUrl: $u} | .capabilities.admin = true') \
    || BROWSER_ADMIN_BUNDLE="$bundle"
  return 0
}

# browser_guard_warnings <verify-json> <session-uuid>
# Logs the WARNINGs that the guard's verify counts for a session call for
# (ADR-0122). Neither changes the run's result, and counts that aren't a JSON
# object log nothing.
#   - Tabs the runner may have left in Chrome: the tabs the guard still owned
#     when the session ended (openTabs) plus the tabs that left the runner's
#     tab group without the runner closing them (droppedTabs). The guard
#     can't see Chrome after the run, and a dropped tab may have been closed
#     outside the run (by a person, say), so the warning says "may have left".
#     Nothing else closes them but a person.
#   - The guard couldn't bring the runner's tab to the front after a
#     resize_window (frontFailed, with the first failure's reason). The runner
#     then does that step in a new tab. automation-denied means macOS hasn't
#     given the factory's process Automation access to Google Chrome.
browser_guard_warnings() {
  local counts="$1" uuid="$2" fields="" left=0 failed=0 reason=""
  fields=$(printf '%s' "$counts" | jq -r '
    def count: if type == "number" and . > 0 then floor else 0 end;
    select(type == "object")
    | [((.openTabs | count) + (.droppedTabs | count)), (.frontFailed | count),
       (.frontFailedReason | if type == "string" then . else "" end)]
    | @tsv' 2>/dev/null) || return 0
  IFS=$'\t' read -r left failed reason <<<"$fields" || return 0
  [[ "$left" =~ ^[0-9]{1,6}$ ]] || left=0
  [[ "$failed" =~ ^[0-9]{1,6}$ ]] || failed=0
  [[ "$reason" =~ ^[a-z][a-z0-9-]{0,39}$ ]] || reason="unknown"
  if [[ "$left" -gt 0 ]]; then
    log "WARNING: the browser runner may have left $left tab(s) open in Chrome (session $uuid); close any still open by hand"
  fi
  if [[ "$failed" -gt 0 ]]; then
    if [[ "$reason" == automation-denied ]]; then
      log "WARNING: the browser guard couldn't bring the runner's tab to the front after resize_window ($reason, session $uuid); give it the one-time Automation grant: docs/operations/factory-runbook.md, \"Resizing and the front tab\""
    else
      log "WARNING: the browser guard couldn't bring the runner's tab to the front after resize_window ($reason, session $uuid)"
    fi
  fi
  return 0
}

# run_browser_task <kind> <run-dir> <target-origin> <bundle-json>
# The ONLY claude call in the factory that gets --chrome. Sets BROWSER_OUT (the
# runner's stdout) and BROWSER_RESULT: "ran" (read the output for the runner's
# own status), "guard-not-loaded", "timeout", "session-limit" or "error".
# Returns 1 only when it couldn't start at all.
run_browser_task() {
  local kind="$1" run_dir="$2" origin="$3" bundle="$4"
  local guard="$SCRIPT_DIR/lib/browser-guard.mjs" cfg settings allowed uuid input start_iso cwd
  local exit_code=0 prompt_file="$BROWSER_PROMPT_FILE" allow_args verify_json="" verify_rc=0
  BROWSER_RESULT="error"
  BROWSER_OUT="$run_dir/runner-output.txt"
  # The usage kind (ADR-0093) is read-only: its own short prompt, and the guard
  # gets exact pages (--allow-url, USAGE_READOUT_URLS) instead of an origin.
  if [[ "$kind" == usage ]]; then
    prompt_file="$USAGE_PROMPT_FILE"
    allow_args=()
    local _u
    for _u in "${USAGE_READOUT_URLS[@]}"; do allow_args+=(--allow-url "$_u"); done
  else
    allow_args=(--allow-origin "$origin")
  fi
  if [[ ! -f "$prompt_file" ]]; then
    log "ERROR: browser runner prompt missing ($prompt_file)"
    return 1
  fi
  mkdir -p "$run_dir/evidence" "$run_dir/guard-state" "$LOG_DIR/browser-guard" || return 1
  cfg="$run_dir/guard-config.json"
  settings="$run_dir/guard-settings.json"
  # Opt-in capabilities (ADR-0073), for the intest and verify kinds only. Each
  # is set up here, before the session, and a setup that fails leaves that
  # capability off: the runner SKIPs the steps that needed it.
  local caps=() tools path_prefix="" fixtures
  if [[ "$kind" != plan && "$kind" != usage ]]; then
    if [[ "${FACTORY_BROWSER_UPLOADS:-0}" == 1 ]]; then
      # Only the spec text goes to node, on stdin: the bundle holds the
      # one-time sign-in links and never touches disk.
      if fixtures=$(echo "$bundle" | jq -r '.fixtureSpecs // ""' \
          | node "$SCRIPT_DIR/lib/browser-fixtures.mjs" make --out "$run_dir/fixtures" 2>>"$LOG_FILE") \
          && echo "$fixtures" | jq -e 'type == "array"' >/dev/null 2>&1; then
        caps+=(--capability uploads --fixtures-dir "$run_dir/fixtures")
        bundle=$(echo "$bundle" | jq --argjson f "$fixtures" '.fixtures = $f | .capabilities.uploads = true')
      else
        log "WARNING: couldn't make the scenario's fixtures ($kind): $(echo "$fixtures" | jq -r '.error // "no output"' 2>/dev/null); uploads are off for this run"
      fi
    fi
    if [[ "${FACTORY_BROWSER_JS:-0}" == 1 ]]; then
      caps+=(--capability js)
      bundle=$(echo "$bundle" | jq '.capabilities.js = true')
    fi
    if [[ "${FACTORY_DEV_INSPECT:-0}" == 1 ]]; then
      local admin_file_arg=()
      [[ "$(echo "$bundle" | jq -r '.capabilities.admin // false')" == true ]] \
        && admin_file_arg=(--admin-account-file "${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE:-}")
      if node "$SCRIPT_DIR/lib/verify-lane.mjs" setup-inspect --run-dir "$run_dir" \
          --key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
          ${admin_file_arg[@]+"${admin_file_arg[@]}"} >>"$LOG_FILE" 2>&1; then
        caps+=(--capability inspect)
        path_prefix="$run_dir/bin:"
        bundle=$(echo "$bundle" | jq '.capabilities.inspect = true')
      else
        log "WARNING: dev-inspect couldn't be set up ($kind); it is off for this run"
      fi
    fi
  fi
  # The settings file is generated by one tested function rather than written
  # here: `claude -p` silently drops a settings file that fails validation, and
  # would then run with Chrome and no guard at all. `verify` below catches that.
  if ! node "$guard" config --out "$cfg" --device "$FACTORY_BROWSER_DEVICE_ID" \
      "${allow_args[@]}" --log-dir "$LOG_DIR/browser-guard" \
      --state-dir "$run_dir/guard-state" --evidence-dir "$run_dir/evidence" \
      ${caps[@]+"${caps[@]}"} >>"$LOG_FILE" 2>&1 \
    || ! node "$guard" settings --config "$cfg" --out "$settings" >>"$LOG_FILE" 2>&1; then
    log "ERROR: browser guard setup failed ($kind); not starting the runner"
    browser_capabilities_cleanup "$run_dir"
    return 1
  fi
  allowed=$(node "$guard" allowed-tools --config "$cfg" 2>>"$LOG_FILE" || echo "")
  tools=$(node "$guard" session-tools --config "$cfg" 2>>"$LOG_FILE" || echo "")
  if [[ -z "$allowed" ]]; then
    log "ERROR: browser guard printed no tool allowlist ($kind); not starting the runner"
    browser_capabilities_cleanup "$run_dir"
    return 1
  fi
  uuid=$(uuidgen | tr '[:upper:]' '[:lower:]')
  # The session id names the guard's decision log for this run
  # ($LOG_DIR/browser-guard/<uuid>.jsonl), which lists the screenshots the
  # guard copied, in order. Publishing them later (ADR-0096) finds it here.
  printf '%s\n' "$uuid" >"$run_dir/session-id" 2>>"$LOG_FILE" || true
  input=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
    "$(cat "$prompt_file")" "$bundle")
  start_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  # FACTORY_BROWSER_MODEL when set, FACTORY_MODEL otherwise (ADR-0080, ADR-0101).
  # --setting-sources "" below drops ~/.claude/settings.json, so without
  # --model the runner would fall back to the CLI's built-in default.
  local runner_model="${FACTORY_BROWSER_MODEL:-${FACTORY_MODEL:-opus[1m]}}"
  log "Invoking the browser runner ($kind, session $uuid, cap ${FACTORY_BROWSER_TIMEOUT_SEC}s, effort=$FACTORY_PLAN_EFFORT, model=$runner_model)"
  # Nothing but this prompt and the guard's settings reach the runner. cwd is
  # an empty directory OUTSIDE the repo (Claude Code walks up from its cwd for
  # CLAUDE.md files and project settings); --setting-sources "" drops the user,
  # project and local settings (plugins, their hooks, the operator's own
  # CLAUDE.md), while the --settings file still loads; and --strict-mcp-config
  # with no --mcp-config leaves only the built-in claude-in-chrome server, so
  # the claude.ai connectors (Gmail, Drive…) aren't even in the session.
  # Resolved (/private/var/…, not /var/…): claude names its transcript
  # folder after the real path, and check_session_limit and the transcript
  # check below look it up by that name.
  # An explicit template, not `-t`: GNU mktemp (CI) rejects a -t prefix with
  # no X's, where macOS's appends them.
  if ! cwd=$(mktemp -d "${TMPDIR:-/tmp}/factory-browser-cwd.XXXXXX") || ! cwd=$(cd "$cwd" && pwd -P); then
    log "ERROR: could not create the browser runner's working directory ($kind)"
    browser_capabilities_cleanup "$run_dir"
    return 1
  fi
  # The prompt goes in on stdin, not argv: the bundle carries the test
  # account's password, and argv is visible to `ps`.
  # --tools is "" (Chrome only) unless the run has dev-inspect, which adds Bash;
  # the guard's Bash hook allows that one command and nothing else (ADR-0073).
  ( cd "$cwd" && printf '%s' "$input" | PATH="$path_prefix$PATH" CLAUDE_CALL_TIMEOUT_SEC="$FACTORY_BROWSER_TIMEOUT_SEC" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p --chrome --permission-mode dontAsk --tools "$tools" \
      --allowedTools "$allowed" --setting-sources "" --strict-mcp-config --settings "$settings" \
      --session-id "$uuid" --model "$runner_model" --effort "$FACTORY_PLAN_EFFORT" ) >"$BROWSER_OUT" 2>>"$LOG_FILE" || exit_code=$?
  browser_capabilities_cleanup "$run_dir"
  # The runner's output becomes a comment: the accounts' emails come out of it
  # here, once, before the report is rendered or read by the verification
  # report (ADR-0073).
  node "$SCRIPT_DIR/lib/browser-report.mjs" redact-emails --in "$BROWSER_OUT" \
    --account-file "${FACTORY_BROWSER_ACCOUNT_FILE:-/nonexistent}" \
    --admin-account-file "${FACTORY_BROWSER_ADMIN_ACCOUNT_FILE:-/nonexistent}" >>"$LOG_FILE" 2>&1 || true
  # A session that ran without the guard's SessionStart record is the one
  # outcome that turns the runner off (until factory:browser-reset): it means
  # claude dropped the settings file and ran Chrome unguarded. A claude that
  # never got as far as a session (a bad flag after a CLI update, a crash on
  # start) leaves no transcript either, and is just an error.
  # verify prints the session's counts as one line of JSON: it goes to the log,
  # and browser_guard_warnings reads it once the session is known to have run.
  verify_json=$(node "$guard" verify --config "$cfg" --session "$uuid" 2>>"$LOG_FILE") || verify_rc=$?
  [[ -z "$verify_json" ]] || printf '%s\n' "$verify_json" >>"$LOG_FILE"
  if [[ $verify_rc -ne 0 ]]; then
    if [[ -n "$(find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -maxdepth 2 -name "$uuid.jsonl" -print 2>/dev/null | head -1)" ]]; then
      log "ERROR: the browser guard did not load for session $uuid; turning the browser runner off"
      BROWSER_RESULT="guard-not-loaded"
    else
      log "ERROR: the browser runner never started a session ($kind, exit $exit_code)"
      BROWSER_RESULT="error"
    fi
    rmdir "$cwd" 2>/dev/null || true
    return 0
  fi
  browser_guard_warnings "$verify_json" "$uuid"
  if [[ $exit_code -eq 0 ]]; then
    BROWSER_RESULT="ran"
  elif [[ $exit_code -eq 124 ]]; then
    log "WARNING: the browser runner timed out ($kind, session $uuid)"
    BROWSER_RESULT="timeout"
  elif check_session_limit "$cwd" "$start_iso"; then
    BROWSER_RESULT="session-limit"
  else
    log "ERROR: the browser runner exited $exit_code ($kind, session $uuid)"
    BROWSER_RESULT="error"
  fi
  rmdir "$cwd" 2>/dev/null || true
  return 0
}

# usage_readout_run — the weekly hosting-usage readout (ADR-0093). One
# read-only browser run on the two usage dashboards, then usage-readout.mjs
# parses what it printed, posts it to Drafto and emails the operator on any
# failure. Never touches the board or GitHub, and never fails the tick.
usage_readout_run() {
  if [[ "$FACTORY_BROWSER" != 1 || "$FACTORY_USAGE_READOUT" != 1 ]]; then
    log "Usage readout off (FACTORY_BROWSER=$FACTORY_BROWSER, FACTORY_USAGE_READOUT=$FACTORY_USAGE_READOUT); nothing to do"
    return 0
  fi
  local run_dir result bundle summary last_file="$REPO_ROOT/logs/usage-readout-last"
  # launchd tries several times on Sunday evening, because a factory browser
  # run may hold --browser's lock at the first slot (the lock check exits
  # quietly). The first attempt that gets here counts: any later slot within
  # 20 hours is skipped, so there is one readout, and at most one email, a week.
  if [[ "${FACTORY_USAGE_READOUT_FORCE:-0}" != 1 && -f "$last_file" \
      && -n "$(find "$last_file" -mmin -1200 2>/dev/null)" ]]; then
    log "Usage readout already ran at $(cat "$last_file" 2>/dev/null); skipping this slot (FACTORY_USAGE_READOUT_FORCE=1 to run again)"
    return 0
  fi
  run_dir="$LOG_DIR/browser-runs/usage-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$run_dir" || return 1
  USAGE_READOUT_URLS=("$FACTORY_USAGE_VERCEL_URL")
  if [[ -n "$FACTORY_USAGE_SUPABASE_URL" ]]; then
    USAGE_READOUT_URLS+=("$FACTORY_USAGE_SUPABASE_URL")
  else
    log "WARNING: FACTORY_USAGE_SUPABASE_URL is not set; the usage readout reads Vercel only"
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] would read ${USAGE_READOUT_URLS[*]} and post to $FACTORY_USAGE_POST_URL"
    return 0
  fi
  local providers="vercel" disabled
  [[ -n "$FACTORY_USAGE_SUPABASE_URL" ]] && providers="vercel,supabase"
  # The browser health latch (browser-health.mjs): once a session ran without
  # the guard, no browser run starts until factory:browser-reset, this one
  # included. It reads the latch itself, not the full preflight, whose checks
  # are about the preview runs' test account.
  disabled=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:browser-status --state-file "$STATE_FILE" 2>>"$LOG_FILE" \
    | jq -r 'if .disabled == true then (.disabledReason // "disabled") else "" end' 2>/dev/null || echo "unknown")
  if [[ -n "$disabled" ]]; then
    result="preflight:disabled:$disabled"
  elif ! pgrep -u "$(id -u)" -x "Google Chrome" >/dev/null 2>&1; then
    result="preflight:chrome-not-running"
  else
    bundle=$(jq -nc --arg device "$FACTORY_BROWSER_DEVICE_ID" --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --arg vercel "$FACTORY_USAGE_VERCEL_URL" --arg supabase "$FACTORY_USAGE_SUPABASE_URL" \
      '{runKind: "usage", browser: {deviceId: $device}, nowIso: $now,
        pages: {vercel: $vercel, supabase: (if $supabase == "" then null else $supabase end)}}')
    if ! run_browser_task usage "$run_dir" "" "$bundle"; then
      result="error"
    else
      result="$BROWSER_RESULT"
    fi
    if [[ "$result" == guard-not-loaded ]]; then
      # The one outcome that turns the runner off: claude ran Chrome unguarded.
      browser_record_result "$result"
    fi
  fi
  summary=$(node "$SCRIPT_DIR/lib/usage-readout.mjs" run --in "$run_dir/runner-output.txt" \
    --runner-result "$result" --url "$FACTORY_USAGE_POST_URL" \
    --secret-file "$FACTORY_USAGE_SECRET_FILE" --to "$ADMIN_EMAIL" --providers "$providers" 2>>"$LOG_FILE") || true
  log "Usage readout ($result): ${summary:-no summary}"
  date -u +%Y-%m-%dT%H:%M:%SZ >"$last_file" 2>/dev/null || true
  return 0
}

# browser_refund_attempt <issue> <head sha> <attempts after the bump> — give
# back an attempt that a browser-side failure spent, so the per-SHA cap counts
# only runs that got as far as the page.
browser_refund_attempt() {
  local left=$(( $3 - 1 ))
  [[ "$left" -ge 0 ]] || left=0
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$1" browserRunAttempts \
    "$2:$left" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# browser_write_candidates — hand this tick's browser-run candidates to
# --browser: the Testing sweep's verify ones first, then the In Test sweep's.
# Written whole (a temp file, then mv), so --browser never reads half a list.
# Never in a dry run.
browser_write_candidates() {
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  # Unquoted on purpose: one candidate per word, one line each.
  printf '%s\n' ${VERIFY_BROWSER_CANDIDATES:-} ${BROWSER_CANDIDATES:-} \
    >"$BROWSER_CANDIDATES_FILE.tmp" 2>>"$LOG_FILE" \
    && mv "$BROWSER_CANDIDATES_FILE.tmp" "$BROWSER_CANDIDATES_FILE" 2>>"$LOG_FILE" || true
}

# browser_claim_sha <issue> <head sha> — record browserRunSha: the browser
# runner is done with this commit (a report, or nothing it could ever run), so
# neither kind starts another session for it.
browser_claim_sha() {
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$1" browserRunSha "$2" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# browser_lane_end <kind> <issue> <head sha> <state> — end the verify lane with
# <state> before any session ran (the --browser loop has just seen the card in
# Testing). A no-op for the intest kind, which has no lane.
browser_lane_end() {
  [[ "$1" == verify ]] || return 0
  shift
  verify_browser_record "$@" || true
  return 0
}

# browser_lane_finish <kind> <issue> <head sha> <state> <run dir> — the same
# after a session: verify_browser_finish, which records only while the card is
# still in its round in Testing. Returns its status (0 for the intest kind).
browser_lane_finish() {
  [[ "$1" == verify ]] || return 0
  shift
  verify_browser_finish "$@"
}

# ── Test-run screenshots (scripts/lib/evidence-upload.mjs, ADR-0096) ───────
# After a run, never inside it: the runner still has no gh, and no Bash but
# ADR-0073's dev-inspect. Only the factory's own node publishes, and only a
# run whose report's secret scan passed. Evidence, never a gate: none of these
# can fail a caller, spend an attempt or move a card.

# evidence_ocr_bin [--no-compile] — print the OCR helper evidence-images.mjs
# scans each screenshot's text with ($LOG_DIR/bin/ocr). It is compiled with
# swiftc from the macOS harness's ocr.swift, which is only read here, when it is
# missing or older than that source. Prints nothing and fails when it can't be
# had: no source, no swiftc, or a failed compile (capped at 300 s).
# --no-compile only takes a helper that is already there (stale or not): the
# --watch tick must never wait for swiftc, so the browser lane's verify run
# compiles it in --browser beforehand.
evidence_ocr_bin() {
  local src="$REPO_ROOT/apps/desktop/e2e/in-test/lib/ocr.swift" bin="$LOG_DIR/bin/ocr"
  if [[ -x "$bin" ]] && { [[ "${1:-}" == --no-compile ]] || [[ ! "$src" -nt "$bin" ]]; }; then
    printf '%s\n' "$bin"
    return 0
  fi
  [[ "${1:-}" != --no-compile ]] || return 1
  [[ -f "$src" ]] && type -P swiftc >/dev/null 2>&1 || return 1
  mkdir -p "$LOG_DIR/bin" 2>>"$LOG_FILE" || return 1
  if node "$SCRIPT_DIR/lib/run-with-timeout.mjs" 300 swiftc -O -o "$bin.tmp" "$src" >>"$LOG_FILE" 2>&1 \
      && mv "$bin.tmp" "$bin" 2>>"$LOG_FILE"; then
    printf '%s\n' "$bin"
    return 0
  fi
  rm -f "$bin.tmp"
  return 1
}

# evidence_ocr_provision — build the OCR helper evidence_ocr_bin uses when it
# is missing or older than ocr.swift, in the background, detached from this
# tick (evidence_ocr_spawn), so a --watch tick never waits for swiftc. For the
# device lane (ADR-0106): its screenshots are published from --watch, with
# --no-compile, and nothing else builds the helper on a Mac mini whose browser
# runner is off. One build at a time: "$bin.building" younger than 10 minutes
# means one is under way. The scan itself stays mandatory: without the helper
# evidence-upload.mjs publishes nothing (ocr-missing). Returns 1 when it
# can't build (no swiftc, no ocr.swift).
evidence_ocr_provision() {
  local src="$REPO_ROOT/apps/desktop/e2e/in-test/lib/ocr.swift" bin="$LOG_DIR/bin/ocr"
  [[ "$FACTORY_EVIDENCE_UPLOAD" == "1" ]] || return 0
  [[ ! -x "$bin" || "$src" -nt "$bin" ]] || return 0
  [[ -f "$src" ]] && type -P swiftc >/dev/null 2>&1 || return 1
  [[ -z "$(find "$bin.building" -mmin -10 2>/dev/null)" ]] || return 0
  mkdir -p "$LOG_DIR/bin" 2>>"$LOG_FILE" && : >"$bin.building" 2>>"$LOG_FILE" || return 1
  if ! evidence_ocr_spawn "$src" "$bin"; then
    rm -f "$bin.building"
    return 1
  fi
  log "Building the OCR helper that scans screenshots for secrets in the background ($bin)"
  return 0
}

# evidence_ocr_spawn <src> <bin> — swiftc -O <src> → <bin> (via <bin>.tmp,
# under the same 300-second cap as evidence_ocr_bin) in its own process group,
# so it outlives the tick; it removes <bin>.building when done.
evidence_ocr_spawn() {
  # shellcheck disable=SC2016 # expanded by the detached sh, not here
  local sh='"$0" "$1" 300 swiftc -O -o "$3.tmp" "$2" && mv "$3.tmp" "$3"; rm -f "$3.tmp" "$3.building"'
  node -e 'const [log, cmd, ...args] = process.argv.slice(1);
    const fd = require("node:fs").openSync(log, "a");
    require("node:child_process").spawn(cmd, args, { detached: true, stdio: ["ignore", fd, fd] }).unref();' \
    "$LOG_FILE" /bin/sh -c "$sh" "$(type -P node)" "$SCRIPT_DIR/lib/run-with-timeout.mjs" "$1" "$2" \
    2>>"$LOG_FILE"
}

# browser_guard_log <run-dir> — the run's guard decision log, from the session
# id run_browser_task wrote; fails when there is none.
browser_guard_log() {
  local sid
  sid=$(head -1 "$1/session-id" 2>/dev/null || echo "")
  [[ "$sid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || return 1
  printf '%s\n' "$LOG_DIR/browser-guard/$sid.jsonl"
}

# evidence_upload <issue> <head-sha> <run-id> <evidence-dir> <guard-log>
#   <render-json> <account-file> <out> [<bypass-file> <signin-key-file>
#   [--no-compile|"" [<source>]]]
# Publish one run's screenshots (evidence-upload.mjs upload): a browser run's
# by default, a device run's with <source> device (ADR-0106). The node
# side refuses for itself when the switch is off, the render was withheld, the
# selftest hasn't passed or the OCR helper is missing, and writes why to
# <out>; a retry reuses <out> or the run's ref, so it never pushes twice. Each
# image's OCR text is scanned for the literals in the secret files given (one
# given but unreadable refuses). --no-compile goes to evidence_ocr_bin.
# Returns 0 when <out> holds a record (published or not: the re-render shows
# either), 1 when there is none and the report should go out as it is.
evidence_upload() {
  local issue_num="$1" head_sha="$2" run_id="$3" evidence_dir="$4" guard_log="$5"
  local render_json="$6" account="$7" out="$8" bypass="${9:-}" signin_key="${10:-}"
  local compile="${11:-}" source="${12:-browser}" ocr="" summary
  if [[ "$FACTORY_EVIDENCE_UPLOAD" == "1" ]] && ! ocr=$(evidence_ocr_bin $compile); then
    ocr=""
    log "WARNING: the OCR helper that scans screenshots for secrets isn't available (swiftc?); #$issue_num's screenshots stay on the Mac mini"
  fi
  if summary=$(node "$SCRIPT_DIR/lib/evidence-upload.mjs" upload --issue "$issue_num" --sha "$head_sha" \
      --run-id "$run_id" --evidence-dir "$evidence_dir" --source "$source" --guard-log "$guard_log" \
      --render-json "$render_json" --account-file "$account" --ocr "$ocr" \
      --bypass-file "$bypass" --signin-key-file "$signin_key" \
      --log-dir "$LOG_DIR" --repo-root "$REPO_ROOT" --out "$out" 2>>"$LOG_FILE") && [[ -s "$out" ]]; then
    log "Issue #$issue_num: screenshots of ${head_sha:0:12} ($run_id): $(printf '%s\n' "$summary" | tail -1)"
    return 0
  fi
  log "WARNING: publishing #$issue_num's screenshots of ${head_sha:0:12} failed (see above); its report keeps them on the Mac mini"
  return 1
}

# browser_publish_screenshots <issue> <head-sha> <run-dir> <body-file> <withheld>
# The intest kind's screenshots: the report is rendered and scanned, so (unless
# it was withheld) publish the run's screenshots and render it again with them
# under its steps. Any failure leaves <body-file> as first rendered, which
# says the screenshots stayed on the Mac mini. Never fails.
browser_publish_screenshots() {
  local issue_num="$1" head_sha="$2" run_dir="$3" body_file="$4" withheld="$5" guard_log="" signin_key
  if [[ "$withheld" != "false" ]]; then
    log "Issue #$issue_num: the browser report was withheld, so its screenshots stay on the Mac mini"
    return 0
  fi
  guard_log=$(browser_guard_log "$run_dir") || guard_log=""
  # The runner never held the bypass secret; the sign-in key minted its link.
  signin_key=""
  [[ ! -e "$FACTORY_BROWSER_SIGNIN_KEY_FILE" ]] || signin_key="$FACTORY_BROWSER_SIGNIN_KEY_FILE"
  evidence_upload "$issue_num" "$head_sha" "intest-${run_dir##*-}" "$run_dir/evidence" "$guard_log" \
    "$run_dir/render.json" "$FACTORY_BROWSER_ACCOUNT_FILE" "$run_dir/upload.json" "" "$signin_key" \
    || return 0
  rm -f "$body_file.images"
  if node "$SCRIPT_DIR/lib/browser-report.mjs" render --kind intest \
      --in "$BROWSER_OUT" --issue "$issue_num" --sha "$head_sha" --evidence-dir "$run_dir/evidence" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" --out "$body_file.images" \
      --json-out "$run_dir/render-images.json" --images-json "$run_dir/upload.json" \
      >>"$LOG_FILE" 2>&1 && [[ -s "$body_file.images" ]] && mv "$body_file.images" "$body_file"; then
    return 0
  fi
  rm -f "$body_file.images"
  log "WARNING: re-rendering #$issue_num's browser report with its screenshots failed; posting it without them"
  return 0
}

# intest_browser_run <issue> <pr> <head sha> — the In Test web run (ADR-0051),
# browser_run's `intest` kind.
intest_browser_run() {
  browser_run intest "$@"
}

# browser_run <kind> <issue> <pr> <head sha> — one browser run: the Web section
# of the factory's own scenario for <head sha>, on that commit's preview.
# Commentary, like intest_handoff: it never moves the card and never spends the
# retry budget. The two kinds share every step but where the result goes:
#
#   intest  The In Test web run (ADR-0051). The report is posted as one issue
#           comment; a FAIL is for the person at the In Test gate to read.
#   verify  The Testing column's browser lane (ADR-0053). It posts nothing: it
#           records the lane's result for the card's round (browser_lane_end,
#           browser_lane_finish), which the Testing sweep waits on and the
#           verification report shows. It runs only for the round's own
#           commit, and ends the lane at once on anything waiting can't fix (a
#           stale branch, no preview in time, the browser unavailable…), so a
#           card never sits out the hold cap for nothing. An exit path that
#           forgets to end the lane leaves it to the hold cap, never stuck.
#
# Both kinds share browserRunSha (the head a run reported on, or found nothing
# to run for) and the per-SHA attempts, so a head verified in Testing isn't run
# again in In Test: the intest kind is the fallback for a head the verify lane
# couldn't report on (verify_browser_unclaim hands a head back to it when the
# verification report couldn't carry the lane's result).
#
# Returns 0 when it ran (or found the run can never happen for this SHA), 1 when
# the card isn't ready this tick (try the next candidate), 2 when the browser
# itself is unavailable or the preview sign-in lease is held (stop trying
# candidates this tick; a busy lease spends, records and posts nothing). A
# verify run that finds the browser unavailable before a session ends its lane
# and returns 1, so the next verify candidate's lane ends this tick too;
# BROWSER_PREFLIGHT_FAILED keeps that to one preflight and one health record per
# --browser run.
browser_run() {
  local kind="$1" issue_num="$2" pr_num="$3" head_sha="$4"
  local state_json scenario_sha run_sha attempts_raw attempts=0 preflight target
  local issue_record comments_json raw bundle origin run_dir body_file render_json status verdict withheld
  local lane="" run_tag="" skip_reason preview_rc=0 preflight_failed=0 finish_rc=0
  case "$kind" in
    intest|verify) ;;
    *) log "ERROR: unknown browser run kind '$kind' for #$issue_num"; return 1 ;;
  esac
  state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
  if [[ "$kind" == verify ]]; then
    # Only for the card's current round, and only while the lane has no result
    # for this commit: --watch listed the card a few minutes ago.
    [[ "$(echo "$state_json" | jq -r '.verifySha // ""' 2>/dev/null)" == "$head_sha" ]] || return 1
    if verify_state_terminal "$(verify_sha_value \
        "$(echo "$state_json" | jq -r '.verifyBrowser // ""' 2>/dev/null)" "$head_sha")"; then
      return 1
    fi
  fi
  run_sha=$(echo "$state_json" | jq -r '.browserRunSha // ""' 2>/dev/null || echo "")
  if [[ "$run_sha" == "$head_sha" ]]; then
    [[ "$kind" == verify ]] || return 1
    # Back in Testing on a head the In Test run already handled (the revision
    # no-op path). Only its own report counts as "already run": a pass that
    # found no Web steps, or a stale branch, left none, and this run reaches the
    # same outcome before any session, with its own reason.
    comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || return 1
    if echo "$comments_json" | jq -e --arg m "drafto-factory-browser-run-sha:$head_sha" \
        'any(.[]; .authorAssociation == "OWNER" and ((.body // "") | contains($m)))' >/dev/null 2>&1; then
      browser_lane_end verify "$issue_num" "$head_sha" "skipped:already-run"
      return 1
    fi
  fi
  # Only after the scenario for this exact commit exists: the runner runs the
  # scenario's own steps, and a refresh may still be pending.
  scenario_sha=$(echo "$state_json" | jq -r '.intestCommentSha // ""' 2>/dev/null || echo "")
  [[ "$scenario_sha" == "$head_sha" ]] || return 1
  attempts_raw=$(echo "$state_json" | jq -r '.browserRunAttempts // ""' 2>/dev/null || echo "")
  if [[ "${attempts_raw%%:*}" == "$head_sha" ]]; then
    attempts="${attempts_raw##*:}"
    [[ "$attempts" =~ ^[0-9]+$ ]] || attempts=0
  fi
  if [[ "$attempts" -ge "$FACTORY_BROWSER_MAX_ATTEMPTS" ]]; then
    browser_lane_end "$kind" "$issue_num" "$head_sha" "unavailable:attempts"
    return 1
  fi
  # The candidate list is a few minutes old by now (--watch wrote it, --release
  # ran since). A push in between would have the runner spend a whole session
  # on a superseded commit's preview, so check the PR's live head first.
  local live_head
  live_head=$(gh pr view "$pr_num" --repo JakubAnderwald/drafto --json headRefOid,state \
    --jq 'select(.state == "OPEN") | .headRefOid' 2>>"$LOG_FILE" || echo "")
  if [[ "$live_head" != "$head_sha" ]]; then
    log "Issue #$issue_num: PR #$pr_num head is now ${live_head:0:12} (not ${head_sha:0:12}) or the PR closed; skipping the browser run until --watch catches up"
    return 1
  fi

  if [[ -n "${BROWSER_PREFLIGHT_FAILED:-}" ]]; then
    # This --browser run already found the browser unavailable: no second
    # check and no second health record.
    preflight="$BROWSER_PREFLIGHT_FAILED"
    preflight_failed=1
    log "Issue #$issue_num: browser run skipped ($preflight)"
  elif ! preflight=$(node "$SCRIPT_DIR/lib/browser-health.mjs" preflight --state-file "$STATE_FILE" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --signin-key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" 2>>"$LOG_FILE"); then
    preflight_failed=1
    log "Issue #$issue_num: browser run skipped (${preflight:-preflight failed})"
    # Recorded even while the runner is disabled: that never builds a streak or
    # sends a second alert, but it is the only path that retries a "disabled"
    # email whose first send failed.
    if [[ "$DRY_RUN" -eq 0 ]]; then
      browser_record_result "preflight:${preflight:-unknown}"
    fi
    preflight="${preflight:-unknown}"
    BROWSER_PREFLIGHT_FAILED="$preflight"
  fi
  if [[ "$preflight_failed" -eq 1 ]]; then
    [[ "$kind" == verify ]] || return 2
    # The operator's to fix, and no wait in Testing fixes it: the lane ends now
    # (the In Test run is the fallback once the browser is back), and so does
    # the next verify candidate's, this tick.
    browser_lane_end verify "$issue_num" "$head_sha" \
      "unavailable:$(verify_browser_preflight_reason "$preflight")"
    return 1
  fi
  target=$(preview_url_for_sha "$head_sha") || preview_rc=$?
  if [[ "$preview_rc" -ne 0 || -z "$target" ]]; then
    if [[ "$preview_rc" -eq 2 ]]; then
      log "Issue #$issue_num: couldn't ask GitHub for ${head_sha:0:12}'s preview deployment; browser run waits"
      return 1
    fi
    log "Issue #$issue_num: no successful Vercel preview deployment for ${head_sha:0:12} yet; browser run waits"
    if [[ "$kind" == verify ]]; then
      verify_browser_preview_wait "$issue_num" "$head_sha" "$state_json" || true
    fi
    return 1
  fi
  issue_record=$(fetch_issue_record "$issue_num") || return 1
  comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || return 1
  raw=$(jq -n --argjson issue "$issue_record" --argjson comments "$comments_json" \
    --arg headSha "$head_sha" --argjson prNumber "$pr_num" --arg targetUrl "$target" \
    --arg accountFile "$FACTORY_BROWSER_ACCOUNT_FILE" --arg deviceId "$FACTORY_BROWSER_DEVICE_ID" \
    --arg runKind "$kind" \
    '{kind: "factory_browser_run", runKind: $runKind,
      issue: {number: $issue.number, title: $issue.title},
      comments: $comments, headSha: $headSha, prNumber: $prNumber,
      targetUrl: $targetUrl, accountFile: $accountFile, deviceId: $deviceId}') || return 1
  # The bundle holds the test account's password: it lives in this variable and
  # on the runner's stdin, never in the log.
  if ! bundle=$(printf '%s' "$raw" | node "$SCRIPT_DIR/lib/factory-bundle.mjs" 2>>"$LOG_FILE"); then
    log "ERROR: building the browser-run bundle failed for #$issue_num"
    return 1
  fi
  if [[ "$(echo "$bundle" | jq -r '.scenario == null' 2>/dev/null)" == "true" ]]; then
    # Nothing to run for this commit: no OWNER scenario with this SHA, or one
    # without a ### Web section (e.g. the fallback comment). Record it so the
    # sweep doesn't rebuild the bundle every tick; a new commit re-arms it.
    skip_reason=$(echo "$bundle" | jq -r '.skipReason // ""' 2>/dev/null || echo "")
    case "$skip_reason" in no-scenario|no-web-steps) ;; *) skip_reason="no-web-steps" ;; esac
    log "Issue #$issue_num: scenario for ${head_sha:0:12} has no Web section to run ($skip_reason); no browser run"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      browser_claim_sha "$issue_num" "$head_sha"
      browser_lane_end "$kind" "$issue_num" "$head_sha" "skipped:$skip_reason"
    fi
    return 1
  fi
  # A branch cut before the sign-in route landed can't sign in on its preview,
  # and no retry fixes that. Checked last, once nothing else stands in the way,
  # so the note never promises a run that something else would stop. The commit
  # gets no session and no health strike; the issue gets one note per commit,
  # and the SHA is recorded only once that note is on the issue.
  local route_rc=0 stale_marker="drafto-factory-browser-stale-branch:${head_sha:0:12}"
  head_has_signin_route "$head_sha" || route_rc=$?
  if [[ "$route_rc" -eq 1 ]]; then
    log "Issue #$issue_num: PR #$pr_num's head ${head_sha:0:12} predates /auth/test-sign-in; no browser run for this commit"
    [[ "$DRY_RUN" -eq 1 ]] && return 1
    if [[ "$kind" == verify ]]; then
      # No note of its own: the verification report tells the reader to update
      # the branch. browserRunSha too, so the In Test run doesn't note it again.
      browser_lane_end verify "$issue_num" "$head_sha" "stale-branch"
      browser_claim_sha "$issue_num" "$head_sha"
      return 1
    fi
    if echo "$comments_json" | jq -e --arg m "$stale_marker" 'any(.[]; .body | contains($m))' >/dev/null 2>&1 \
        || gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
          --body "🏭 **No browser run for \`${head_sha:0:7}\`.**

PR #$pr_num's branch was cut before the preview sign-in route (\`/auth/test-sign-in\`) \
landed on \`main\`, so the factory's browser runner can't sign in on its preview. \
Merge \`main\` into the branch (the **Update branch** button on PR #$pr_num, not \
\"Update with rebase\") and the next commit gets a browser run. The card is unaffected.

<!-- $stale_marker -->" >>"$LOG_FILE" 2>&1; then
      browser_claim_sha "$issue_num" "$head_sha"
    else
      log "WARNING: posting the stale-branch note on #$issue_num failed; trying again next tick"
    fi
    return 1
  elif [[ "$route_rc" -ne 0 ]]; then
    log "WARNING: couldn't check whether ${head_sha:0:12} has /auth/test-sign-in; running anyway"
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    if [[ "$kind" == verify ]]; then
      log "DRY-RUN: would run the Testing browser lane (verify) for #$issue_num on $target"
    else
      log "DRY-RUN: would run the In Test web steps for #$issue_num on $target"
    fi
    return 0
  fi
  # The one-time sign-in link, minted last so it is as fresh as possible when
  # the runner opens it. It is a login token: it lives in the bundle on the
  # runner's stdin and nowhere else, never in the log.
  #
  # Minted under the sign-in lease (SIGNIN_LEASE_FILE): Supabase keeps one live
  # magic-link token per user, and the verification shell lane signs in as the
  # same test account from a detached run. A mint of its own between this mint
  # and the runner opening the link would end this run as signin-failed: an
  # attempt and a health strike for nothing. Taken here, after every cheap
  # check, and held FACTORY_SIGNIN_LEASE_SEC (the runner opens its link early);
  # released once the runner is done (browser_signin_release, and cleanup() if
  # this process dies first). Busy (exit 3): the holder signs in within seconds
  # (the shell lane) or its lease expires, so this run waits for the next
  # --browser tick, spending no attempt and recording, writing and posting
  # nothing. The verify lane stays non-terminal, so --watch queues it again;
  # the In Test sweep lists its candidates afresh every tick.
  local sign_in_url mint_rc=0 lease_owner="browser:$kind:$issue_num:${head_sha:0:12}" holder
  sign_in_url=$(node "$SCRIPT_DIR/lib/browser-signin.mjs" mint \
      --key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --origin "$target" --lease-file "$SIGNIN_LEASE_FILE" --owner "$lease_owner" \
      --hold-sec "$FACTORY_SIGNIN_LEASE_SEC" 2>>"$LOG_FILE") || mint_rc=$?
  if [[ "$mint_rc" -eq 3 ]]; then
    holder=$(printf '%s\n' "$sign_in_url" | tail -1 \
      | jq -r '"\(.owner // "unknown") until \(.until // "unknown")"' 2>/dev/null || echo "unknown")
    log "Issue #$issue_num: the preview sign-in lease is held (${holder:-unknown}); browser run ($kind) deferred to the next --browser tick"
    return 2
  fi
  # Exit 0 means the lease is held (or the lease file couldn't be used and the
  # mint went ahead without it, warning in the log): from here, give it back.
  [[ "$mint_rc" -ne 0 ]] || BROWSER_SIGNIN_LEASE_OWNER="$lease_owner"
  if [[ "$mint_rc" -ne 0 || -z "$sign_in_url" ]]; then
    browser_signin_release
    log "Issue #$issue_num: minting the runner's sign-in link failed (reason above); no browser run"
    browser_record_result "preflight:signin-mint"
    browser_lane_end "$kind" "$issue_num" "$head_sha" "unavailable:signin-mint"
    return 2
  fi
  if ! bundle=$(echo "$bundle" | jq --arg u "$sign_in_url" '.account.signInUrl = $u'); then
    log "ERROR: could not add the sign-in link to the browser-run bundle for #$issue_num"
    browser_signin_release
    return 1
  fi
  browser_admin_link "$kind" "$issue_num" "$head_sha" "$target" "$bundle"
  bundle="$BROWSER_ADMIN_BUNDLE"

  attempts=$((attempts + 1))
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" browserRunAttempts \
    "$head_sha:$attempts" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  origin=$(echo "$bundle" | jq -r '.target.origin')
  [[ "$kind" == intest ]] || run_tag="$kind-"
  run_dir="$LOG_DIR/browser/issue-$issue_num-${head_sha:0:12}-$run_tag$(date +%Y%m%dT%H%M%S)"
  log "Issue #$issue_num: browser run ($kind) $attempts/$FACTORY_BROWSER_MAX_ATTEMPTS for ${head_sha:0:12} on $origin"
  local task_rc=0
  run_browser_task "$kind" "$run_dir" "$origin" "$bundle" || task_rc=$?
  # The runner is done with its link, whatever the session did (ran, failed,
  # timed out, or never started): give the lease back before anything else.
  browser_signin_release
  if [[ "$task_rc" -ne 0 ]]; then
    browser_record_result error
    # Nothing ran (the guard or the prompt couldn't be set up): the operator's
    # to fix, so the verify lane ends now and gives the attempt back.
    if [[ "$kind" == verify ]]; then
      browser_refund_attempt "$issue_num" "$head_sha" "$attempts"
      browser_lane_end verify "$issue_num" "$head_sha" "unavailable:runner-start"
    fi
    return 2
  fi
  # `lane` is the verify lane's result, recorded once the run is over; empty
  # while the run may still be retried (an attempt is left).
  case "$BROWSER_RESULT" in
    ran) followup_file_from_output "$issue_num" "browser-$kind" "$BROWSER_OUT" ;;
    session-limit)
      browser_refund_attempt "$issue_num" "$head_sha" "$attempts"
      pause_for_session_limit
      lane="unavailable:session-limit"
      ;;
    guard-not-loaded)
      # The runner is now off; refund so the card gets its run after the reset.
      browser_refund_attempt "$issue_num" "$head_sha" "$attempts"
      browser_record_result "$BROWSER_RESULT"
      lane="unavailable:guard"
      ;;
    timeout)
      # The attempt stays spent, so a hanging runner can't run every tick. The
      # verify lane ends here; the In Test run may use an attempt that's left.
      browser_record_result "$BROWSER_RESULT"
      lane="timeout"
      ;;
    *)
      browser_record_result "$BROWSER_RESULT"
      [[ "$attempts" -lt "$FACTORY_BROWSER_MAX_ATTEMPTS" ]] || lane="unavailable:runner-error"
      ;;
  esac
  if [[ "$BROWSER_RESULT" != "ran" ]]; then
    [[ -z "$lane" ]] || browser_lane_finish "$kind" "$issue_num" "$head_sha" "$lane" "$run_dir" || true
    return 2
  fi

  if [[ "$kind" == verify ]]; then
    body_file="$run_dir/section.md"
  else
    body_file="$run_dir/comment.md"
  fi
  if ! render_json=$(node "$SCRIPT_DIR/lib/browser-report.mjs" render --kind "$kind" \
      --in "$BROWSER_OUT" --issue "$issue_num" --sha "$head_sha" --evidence-dir "$run_dir/evidence" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" --out "$body_file" \
      --json-out "$run_dir/render.json" 2>>"$LOG_FILE"); then
    log "ERROR: rendering the browser report failed for #$issue_num (output kept in $run_dir)"
    browser_record_result malformed
    if [[ "$attempts" -ge "$FACTORY_BROWSER_MAX_ATTEMPTS" ]]; then
      browser_lane_finish "$kind" "$issue_num" "$head_sha" "unavailable:malformed" "$run_dir" || true
    fi
    return 2
  fi
  status=$(echo "$render_json" | jq -r '.status // "malformed"' 2>/dev/null || echo "malformed")
  verdict=$(echo "$render_json" | jq -r '.verdict // "none"' 2>/dev/null || echo "none")
  withheld=$(echo "$render_json" | jq -r '.withheld // false' 2>/dev/null || echo "false")
  log "Issue #$issue_num: browser run finished (browser=$status verdict=$verdict withheld=$withheld; evidence in $run_dir)"
  browser_record_result "$status"
  case "$status" in
    unavailable|auth-expired)
      # The operator's problem, not the reporter's: the health tracker emails
      # about it and the issue gets no comment. Refunded, so the card still
      # gets its run once the browser is fixed. These fail fast (the runner
      # stops at the browser check or the first login wall), so retrying each
      # tick is cheap. The verify lane ends at once (the In Test run is the
      # fallback).
      browser_refund_attempt "$issue_num" "$head_sha" "$attempts"
      lane="unavailable:auth-expired"
      [[ "$status" != unavailable ]] || lane="unavailable:chrome"
      browser_lane_finish "$kind" "$issue_num" "$head_sha" "$lane" "$run_dir" || true
      return 2
      ;;
    signin-failed)
      # The route check above skips branches without /auth/test-sign-in, so
      # this is usually the environment: a preview not on dev Supabase, or a
      # test account that's gone or unapproved. (Or a stale branch the check
      # couldn't ask GitHub about.) No retry fixes that: the attempt stays
      # spent, the issue gets no comment, and the health tracker tells the
      # operator.
      log "Issue #$issue_num: the runner couldn't sign in on the preview with its one-time link; nothing posted (see $run_dir)"
      browser_lane_finish "$kind" "$issue_num" "$head_sha" "unavailable:signin-failed" "$run_dir" || true
      return 2
      ;;
    malformed)
      # No status line: nothing trustworthy to post. The attempt stays spent;
      # the next one may produce a report.
      log "Issue #$issue_num: the browser runner's output had no status line; nothing posted (see $run_dir)"
      if [[ "$attempts" -ge "$FACTORY_BROWSER_MAX_ATTEMPTS" ]]; then
        browser_lane_finish "$kind" "$issue_num" "$head_sha" "unavailable:malformed" "$run_dir" || true
      fi
      return 2
      ;;
  esac
  if [[ "$kind" == verify ]]; then
    # Its screenshots are published when --watch composes the verification
    # report, and that tick never compiles the OCR helper: have it ready now,
    # here in --browser, where a compile can't hold anything up.
    if [[ "$FACTORY_EVIDENCE_UPLOAD" == "1" ]] && ! evidence_ocr_bin >/dev/null; then
      log "WARNING: the OCR helper that scans screenshots for secrets couldn't be built (swiftc?); #$issue_num's Web screenshots will stay on the Mac mini"
    fi
    # Nothing is posted: verify_promote posts the verification report, once,
    # with this run in its Web lane. browserRunSha only once the result is
    # recorded for a card known to be in Testing: a card that left meanwhile,
    # or one the board couldn't confirm, still gets its In Test run.
    browser_lane_finish verify "$issue_num" "$head_sha" "reported:$verdict" "$run_dir" || finish_rc=$?
    [[ "$finish_rc" -ne 0 ]] || browser_claim_sha "$issue_num" "$head_sha"
    return 0
  fi
  # The verify kind publishes nothing here: its screenshots go into the
  # verification report, when verify_compose_report composes it.
  browser_publish_screenshots "$issue_num" "$head_sha" "$run_dir" "$body_file" "$withheld"
  if gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file "$body_file" >>"$LOG_FILE" 2>&1; then
    browser_claim_sha "$issue_num" "$head_sha"
  else
    log "WARNING: posting the browser report on #$issue_num failed; it stays in $body_file"
  fi
  return 0
}

# ── Plan-stage browser probe (scripts/lib/plan-probe.mjs, ADR-0071) ─────────
# The planner can't open a browser (it runs --no-chrome, with Bash), and before
# a PR there is no preview. A probe gives it one. In --plan, bash stages a dir
# the planner may write checks, header paths and a spike into; after the run,
# plan-probe.mjs validates and scans them and pushes factory/plan-probe-<issue>
# (never a PR). --browser waits for its preview, records an allowlist of
# response headers, runs the planner's checks through the one locked-down
# runner (the `plan` kind), posts one probe report and deletes the branch. The
# next replan folds the result into the plan. Housekeeping at the top of every
# --plan tick ends what can't go on and reaps orphan branches.

plan_probe_enabled() {
  [[ "$FACTORY_PLAN_PROBE" == "1" ]] && browser_kind_enabled plan
}

# plan_probe <command> [flags…] — plan-probe.mjs on the factory's state.
plan_probe() {
  node "$SCRIPT_DIR/lib/plan-probe.mjs" "$@" --state-file "$STATE_FILE" 2>>"$LOG_FILE"
}

# plan_probe_prepare <issue> <bundle> [<fold results json>]
# Before a planner run. Sets PLAN_PROBE_JSON (the bundle's `probe`: available,
# or why not, plus a result to fold in), PLAN_PROBE_STAGED (1 when this run
# has a staging dir, which plan_probe_finalize must settle) and
# PLAN_CALL_TIMEOUT (the planner's wall cap: longer when a probe is available).
plan_probe_prepare() {
  local issue_num="$1" bundle="$2" results="${3:-null}" platforms avail staged dir kind_on=0
  PLAN_PROBE_JSON="null"
  PLAN_PROBE_STAGED=0
  PLAN_CALL_TIMEOUT="$CLAUDE_CALL_TIMEOUT_SEC"
  browser_kind_enabled plan && kind_on=1
  platforms=$(echo "$bundle" | jq -r '.spec.affectedPlatforms // [] | join(",")' 2>/dev/null || echo "")
  if ! avail=$(plan_probe availability --issue "$issue_num" --phase "$PHASE" \
      --enabled "$FACTORY_PLAN_PROBE" --kind-on "$kind_on" --platforms "$platforms" \
      --max-rounds "$FACTORY_PLAN_PROBE_MAX_ROUNDS"); then
    log "WARNING: plan-probe availability failed for #$issue_num; no probe this run"
    avail='{"available":false,"reason":"off"}'
  fi
  if [[ "$(echo "$avail" | jq -r '.available' 2>/dev/null)" == "true" && "$DRY_RUN" -eq 0 ]]; then
    if staged=$(plan_probe stage --issue "$issue_num" --root "$PLAN_PROBE_ROOT") \
        && dir=$(echo "$staged" | jq -er '.dir'); then
      PLAN_PROBE_STAGED=1
      avail=$(echo "$avail" | jq -c --arg d "$dir" '. + {dir: $d}')
      if [[ "$FACTORY_PLAN_PROBE_TIMEOUT_SEC" -gt "$PLAN_CALL_TIMEOUT" ]]; then
        PLAN_CALL_TIMEOUT="$FACTORY_PLAN_PROBE_TIMEOUT_SEC"
      fi
    else
      log "WARNING: staging a plan probe failed for #$issue_num; no probe this run"
      avail='{"available":false,"reason":"off"}'
    fi
  fi
  PLAN_PROBE_JSON=$(echo "$avail" | jq -c --argjson r "$results" --arg spike "$FACTORY_PLAN_PROBE_SPIKE" \
    '{available, reason, dir: (.dir // null), round, maxRounds,
      spikeAllowed: ($spike == "1"), results: $r}' 2>/dev/null || echo "null")
}

# plan_probe_post <issue> — compose the probe's report comment (scanned and
# defanged in node) and post it. The planner's copy for the fold is written
# alongside, so a failed post never blocks the fold.
plan_probe_post() {
  local issue_num="$1" out body
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  body=$(mktemp "${TMPDIR:-/tmp}/plan-probe-comment.XXXXXX") || return 0
  if out=$(plan_probe compose --issue "$issue_num" --root "$PLAN_PROBE_ROOT" --out "$body" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" --signin-key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" \
      --bypass-file "$FACTORY_VERIFY_BYPASS_FILE" --secrets-dir "$FACTORY_SECRETS_DIR"); then
    [[ "$(echo "$out" | jq -r '.withheld')" != "true" ]] \
      || log "WARNING: #$issue_num's plan probe report matched a secret pattern; posting the withheld notice"
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file "$body" >>"$LOG_FILE" 2>&1 \
      || log "WARNING: posting #$issue_num's plan probe report failed; the planner still reads it"
  else
    log "ERROR: composing #$issue_num's plan probe report failed"
  fi
  rm -f "$body"
  return 0
}

# plan_probe_end <issue> <status> [<end flags>…] — end the round: record the
# status, delete the branch under its lease, and post the report unless it was
# cancelled.
plan_probe_end() {
  local issue_num="$1" status="$2" out
  shift 2
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would end #$issue_num's plan probe as $status"
    return 0
  fi
  if ! out=$(plan_probe end --issue "$issue_num" --root "$PLAN_PROBE_ROOT" --repo-root "$REPO_ROOT" \
      --status "$status" "$@"); then
    log "ERROR: ending #$issue_num's plan probe ($status) failed"
    return 1
  fi
  log "Issue #$issue_num: plan probe ended as $status (branch deleted: $(echo "$out" | jq -r '.deleted'))"
  [[ "$(echo "$out" | jq -r '.post')" != "true" ]] || plan_probe_post "$issue_num"
  return 0
}

# plan_probe_finalize <issue> <action> — settle this run's staging once the
# planner is done: push the probe when the run produced a plan (planned,
# replanned, noop) and the planner wrote checks; drop the staging on anything
# else (`discard`, blocked, a failed run). A rejected or failed probe gets its
# report at once, so the next replan folds it in.
plan_probe_finalize() {
  local issue_num="$1" action="$2" main_sha out result
  [[ "${PLAN_PROBE_STAGED:-0}" -eq 1 ]] || return 0
  PLAN_PROBE_STAGED=0
  # Built on the commit the planner read: the factory checkout's HEAD, which
  # the loop resets to origin/main at the top of the tick. Not origin/main now:
  # an earlier mode may have fetched since, and the spike's files are complete
  # contents written against what the planner read, so building them onto a
  # newer main could silently undo a change that landed in between. The report
  # names the commit. A HEAD that isn't on main gets no probe.
  main_sha=$(git -C "$REPO_ROOT" rev-parse --verify --quiet HEAD 2>>"$LOG_FILE" || echo "")
  if [[ -n "$main_sha" ]] \
      && ! git -C "$REPO_ROOT" merge-base --is-ancestor "$main_sha" origin/main 2>>"$LOG_FILE"; then
    log "WARNING: the factory checkout's HEAD (${main_sha:0:12}) isn't on origin/main; no plan probe from it"
    main_sha=""
  fi
  [[ -n "$main_sha" ]] || action=discard
  if ! out=$(plan_probe finalize --issue "$issue_num" --root "$PLAN_PROBE_ROOT" --repo-root "$REPO_ROOT" \
      --action "$action" --main-sha "${main_sha:-unknown}" --max-rounds "$FACTORY_PLAN_PROBE_MAX_ROUNDS" \
      --spike "$FACTORY_PLAN_PROBE_SPIKE" --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --signin-key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --bypass-file "$FACTORY_VERIFY_BYPASS_FILE" \
      --secrets-dir "$FACTORY_SECRETS_DIR"); then
    # The staging stays recorded: the next tick's housekeeping ends it.
    log "ERROR: settling #$issue_num's plan probe failed (see above)"
    return 0
  fi
  result=$(echo "$out" | jq -r '.result // ""')
  case "$result" in queued | rejected | failed) PLAN_PROBE_RECORDS=1 ;; esac
  case "$result" in
    queued)
      log "Issue #$issue_num: plan probe queued ($(echo "$out" | jq -r '.probeId'), $(echo "$out" | jq -r '.sha[0:12]'), spike: $(echo "$out" | jq -r '.spike'))" ;;
    rejected|failed)
      log "Issue #$issue_num: plan probe $result ($(echo "$out" | jq -r '.reason'))"
      [[ "$(echo "$out" | jq -r '.post')" != "true" ]] || plan_probe_post "$issue_num" ;;
    *) ;;
  esac
  return 0
}

# plan_probe_fold_due <issue> <comments json> — the finished round the next
# replan must fold into the plan, as the bundle's probe.results; prints nothing
# when none is due (no result, already acked in the OWNER plan, or the fold cap
# reached).
plan_probe_fold_due() {
  local issue_num="$1" comments="$2" f out
  # Nothing on record (plan_probe_housekeeping, this tick): no fold to ask about.
  [[ "${PLAN_PROBE_RECORDS:-1}" -eq 1 ]] || return 0
  f=$(mktemp "${TMPDIR:-/tmp}/plan-probe-comments.XXXXXX") || return 0
  printf '%s' "$comments" >"$f"
  out=$(plan_probe fold-due --issue "$issue_num" --root "$PLAN_PROBE_ROOT" --comments-file "$f" \
    --max-folds "$FACTORY_PLAN_PROBE_MAX_FOLDS" || echo '{"due":false}')
  rm -f "$f"
  [[ "$(echo "$out" | jq -r '.due' 2>/dev/null)" == "true" ]] && echo "$out" | jq -c '.results'
  return 0
}

# plan_probe_fold_end <issue> <probe id> — after a fold replan: folded once the
# OWNER plan carries the ack, or once the fold cap is spent.
plan_probe_fold_end() {
  local issue_num="$1" probe_id="$2" comments f out
  comments=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || return 0
  f=$(mktemp "${TMPDIR:-/tmp}/plan-probe-comments.XXXXXX") || return 0
  printf '%s' "$comments" >"$f"
  out=$(plan_probe fold-end --issue "$issue_num" --probe-id "$probe_id" --comments-file "$f" \
    --max-folds "$FACTORY_PLAN_PROBE_MAX_FOLDS" || echo '{}')
  rm -f "$f"
  case "$(echo "$out" | jq -r '.why // ""')" in
    acked) log "Issue #$issue_num: plan probe $probe_id folded into the plan" ;;
    gave-up) log "WARNING: #$issue_num's plan never acked probe $probe_id after $FACTORY_PLAN_PROBE_MAX_FOLDS replans; not asking again" ;;
    no-ack) log "WARNING: #$issue_num's replan didn't ack probe $probe_id; the next tick asks again" ;;
  esac
  return 0
}

# plan_probe_housekeeping — the top of every --plan tick (every phase): ends
# probes that can't go on (card left Plan Review, switched off, past the
# deadline, a staging a killed tick left) and deletes probe branches nothing
# owns. A board that can't be read leaves the column checks for the next tick.
plan_probe_housekeeping() {
  local review_json planning_json review="" planning="" boards_ok=1 enabled=0 out n i issue action
  plan_probe_enabled && enabled=1
  # PLAN_PROBE_RECORDS: does any issue have a probe on record? Without one,
  # and with the probe off (the default), there is nothing to end or reap, so
  # the tick spends no board query or ls-remote on it, and the replan sweep
  # asks no card about a fold.
  PLAN_PROBE_RECORDS=0
  if jq -e '[(.issues // {})[] | select(.planProbeId != null or .planProbeStaging != null)] | length > 0' \
      "$STATE_FILE" >/dev/null 2>&1; then
    PLAN_PROBE_RECORDS=1
  fi
  [[ "$enabled" -eq 1 || "$PLAN_PROBE_RECORDS" -eq 1 ]] || return 0
  # Only a real answer counts: an empty list read from a failed query would
  # look like "no card in Plan Review" and cancel every queued probe.
  review_json=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items --status "Plan Review" \
    2>>"$LOG_FILE") || boards_ok=0
  planning_json=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items --status "Planning" \
    2>>"$LOG_FILE") || boards_ok=0
  if [[ "$boards_ok" -eq 1 ]] \
      && review=$(echo "$review_json" | jq -er 'if type == "array" then [.[].issueNumber | tostring] | join(",") else error end' 2>/dev/null) \
      && planning=$(echo "$planning_json" | jq -er 'if type == "array" then [.[].issueNumber | tostring] | join(",") else error end' 2>/dev/null); then
    :
  else
    boards_ok=0
    review=""
    planning=""
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    return 0
  fi
  if ! out=$(plan_probe housekeeping --root "$PLAN_PROBE_ROOT" --repo-root "$REPO_ROOT" \
      --plan-review "${review:-}" --planning "${planning:-}" --enabled "$enabled" --boards-ok "$boards_ok"); then
    log "WARNING: plan-probe housekeeping failed (see above); trying again next tick"
    return 0
  fi
  n=$(echo "$out" | jq '.actions | length' 2>/dev/null || echo 0)
  for ((i=0; i<n; i++)); do
    issue=$(echo "$out" | jq -r ".actions[$i].issue")
    action=$(echo "$out" | jq -r ".actions[$i].action")
    log "Issue #$issue: plan probe housekeeping: $action"
    [[ "$(echo "$out" | jq -r ".actions[$i].post")" != "true" ]] || plan_probe_post "$issue"
  done
  return 0
}

# plan_probe_browser_run <issue> <probe sha> — one --browser step for a queued
# plan-stage probe. Returns like browser_run: 0 when it ran (or ended the
# round), 1 when it isn't ready this tick (try the next candidate), 2 when the
# browser is unavailable or the sign-in lease is held (stop trying this tick).
# It shares the runner, the health tracker and the sign-in lease with
# browser_run, but none of its per-PR keys (browserRunSha, browserRunAttempts).
plan_probe_browser_run() {
  local issue_num="$1" probe_sha="$2" state_json probe_id dir remote pstate pstate_word url waited cap
  local attempts_raw attempts=0 preflight issue_record checks raw bundle sign_in_url mint_rc=0 holder
  local lease_owner run_dir task_rc=0 render_json status verdict
  state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
  [[ "$(echo "$state_json" | jq -r '.planProbeStatus // ""')" == "queued" ]] || return 1
  [[ "$(echo "$state_json" | jq -r '.planProbeSha // ""')" == "$probe_sha" ]] || return 1
  probe_id=$(echo "$state_json" | jq -r '.planProbeId // ""')
  dir="$PLAN_PROBE_ROOT/$probe_id"
  # The branch must still be the commit bash pushed: anything else is code no
  # one validated or scanned.
  if ! remote=$(git -C "$REPO_ROOT" ls-remote origin "refs/heads/factory/plan-probe-$issue_num" 2>>"$LOG_FILE"); then
    log "Issue #$issue_num: couldn't read the plan probe branch; its browser run waits"
    return 1
  fi
  if [[ "${remote%%[[:space:]]*}" != "$probe_sha" ]]; then
    plan_probe_end "$issue_num" "failed:branch-moved"
    return 1
  fi
  pstate=$(plan_probe preview-state --issue "$issue_num") || pstate='{"state":"unknown"}'
  pstate_word=$(echo "$pstate" | jq -r '.state // "unknown"')
  waited=$(echo "$pstate" | jq -r '.waitedMin // 0')
  [[ "$waited" =~ ^[0-9]+$ ]] || waited=0
  case "$pstate_word" in
    ready) url=$(echo "$pstate" | jq -r '.url') ;;
    failed)
      plan_probe_end "$issue_num" "failed:build"
      return 1
      ;;
    pending|building)
      cap="$FACTORY_PLAN_PROBE_PREVIEW_WAIT_MIN"
      [[ "$pstate_word" == pending ]] || cap=$((cap * 3))
      if [[ "$waited" -ge "$cap" ]]; then
        plan_probe_end "$issue_num" "failed:no-preview"
      else
        log "Issue #$issue_num: plan probe preview is $pstate_word (${waited} min); its browser run waits"
      fi
      return 1
      ;;
    *)
      log "Issue #$issue_num: couldn't read the plan probe's preview state; its browser run waits"
      return 1
      ;;
  esac
  # Headers first, once per probe, before anything that needs Chrome: a round
  # the browser never reaches still reports them.
  if [[ "$DRY_RUN" -eq 0 && ! -f "$dir/headers.json" ]]; then
    plan_probe capture-headers --issue "$issue_num" --root "$PLAN_PROBE_ROOT" --origin "$url" \
      --bypass-file "$FACTORY_VERIFY_BYPASS_FILE" >>"$LOG_FILE" \
      || log "WARNING: capturing #$issue_num's plan probe headers failed; the report goes without them"
  fi
  attempts_raw=$(echo "$state_json" | jq -r '.planProbeAttempts // ""')
  if [[ "${attempts_raw%:*}" == "$probe_sha" ]]; then
    attempts="${attempts_raw##*:}"
    [[ "$attempts" =~ ^[0-9]+$ ]] || attempts=0
  fi
  if [[ "$attempts" -ge "$FACTORY_PLAN_PROBE_MAX_ATTEMPTS" ]]; then
    plan_probe_end "$issue_num" "failed:runner"
    return 1
  fi
  if [[ -n "${BROWSER_PREFLIGHT_FAILED:-}" ]]; then
    log "Issue #$issue_num: plan probe browser run skipped ($BROWSER_PREFLIGHT_FAILED)"
    return 2
  fi
  if ! preflight=$(node "$SCRIPT_DIR/lib/browser-health.mjs" preflight --state-file "$STATE_FILE" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --signin-key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" 2>>"$LOG_FILE"); then
    log "Issue #$issue_num: plan probe browser run skipped (${preflight:-preflight failed})"
    [[ "$DRY_RUN" -eq 1 ]] || browser_record_result "preflight:${preflight:-unknown}"
    BROWSER_PREFLIGHT_FAILED="${preflight:-unknown}"
    return 2
  fi
  checks=$(cat "$dir/checks.md" 2>/dev/null || echo "")
  issue_record=$(fetch_issue_record "$issue_num") || return 1
  raw=$(jq -n --argjson issue "$issue_record" --arg headSha "$probe_sha" --arg targetUrl "$url" \
    --arg accountFile "$FACTORY_BROWSER_ACCOUNT_FILE" --arg deviceId "$FACTORY_BROWSER_DEVICE_ID" \
    --arg checks "$checks" --arg probeId "$probe_id" \
    '{kind: "factory_browser_run", runKind: "plan",
      issue: {number: $issue.number, title: $issue.title},
      headSha: $headSha, targetUrl: $targetUrl, accountFile: $accountFile,
      deviceId: $deviceId, checks: $checks, probeId: $probeId}') || return 1
  if ! bundle=$(printf '%s' "$raw" | node "$SCRIPT_DIR/lib/factory-bundle.mjs" 2>>"$LOG_FILE"); then
    log "ERROR: building the plan probe's browser bundle failed for #$issue_num"
    return 1
  fi
  if [[ "$(echo "$bundle" | jq -r '.checks == null' 2>/dev/null)" == "true" ]]; then
    plan_probe_end "$issue_num" "failed:runner"
    return 1
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would run #$issue_num's plan probe checks on $url"
    return 0
  fi
  # The same one-time sign-in link and lease as browser_run: minted last, so
  # it is fresh when the runner opens it, and never in the log.
  lease_owner="browser:plan:$issue_num:${probe_sha:0:12}"
  sign_in_url=$(node "$SCRIPT_DIR/lib/browser-signin.mjs" mint \
      --key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --origin "$url" --lease-file "$SIGNIN_LEASE_FILE" --owner "$lease_owner" \
      --hold-sec "$FACTORY_SIGNIN_LEASE_SEC" 2>>"$LOG_FILE") || mint_rc=$?
  if [[ "$mint_rc" -eq 3 ]]; then
    holder=$(printf '%s\n' "$sign_in_url" | tail -1 \
      | jq -r '"\(.owner // "unknown") until \(.until // "unknown")"' 2>/dev/null || echo "unknown")
    log "Issue #$issue_num: the preview sign-in lease is held (${holder:-unknown}); plan probe run deferred"
    return 2
  fi
  [[ "$mint_rc" -ne 0 ]] || BROWSER_SIGNIN_LEASE_OWNER="$lease_owner"
  if [[ "$mint_rc" -ne 0 || -z "$sign_in_url" ]]; then
    browser_signin_release
    log "Issue #$issue_num: minting the plan probe's sign-in link failed (reason above)"
    browser_record_result "preflight:signin-mint"
    return 2
  fi
  if ! bundle=$(echo "$bundle" | jq --arg u "$sign_in_url" '.account.signInUrl = $u'); then
    browser_signin_release
    return 1
  fi
  plan_probe attempt --issue "$issue_num" --op bump >>"$LOG_FILE" || true
  attempts=$((attempts + 1))
  run_dir="$LOG_DIR/browser/issue-$issue_num-probe-$probe_id-$(date +%Y%m%dT%H%M%S)"
  log "Issue #$issue_num: plan probe browser run $attempts/$FACTORY_PLAN_PROBE_MAX_ATTEMPTS for ${probe_sha:0:12} on $url"
  run_browser_task plan "$run_dir" "$url" "$bundle" || task_rc=$?
  browser_signin_release
  if [[ "$task_rc" -ne 0 ]]; then
    browser_record_result error
    plan_probe attempt --issue "$issue_num" --op refund >>"$LOG_FILE" || true
    return 2
  fi
  case "$BROWSER_RESULT" in
    ran) followup_file_from_output "$issue_num" plan-probe "$BROWSER_OUT" ;;
    session-limit)
      plan_probe attempt --issue "$issue_num" --op refund >>"$LOG_FILE" || true
      pause_for_session_limit
      return 2
      ;;
    guard-not-loaded)
      plan_probe attempt --issue "$issue_num" --op refund >>"$LOG_FILE" || true
      browser_record_result "$BROWSER_RESULT"
      return 2
      ;;
    *)
      # A timeout or an error keeps its attempt, so a hanging runner can't run
      # every tick; the round ends once they are spent.
      browser_record_result "$BROWSER_RESULT"
      [[ "$attempts" -lt "$FACTORY_PLAN_PROBE_MAX_ATTEMPTS" ]] \
        || plan_probe_end "$issue_num" "failed:runner" --run-dir "$run_dir"
      return 2
      ;;
  esac
  if ! render_json=$(node "$SCRIPT_DIR/lib/browser-report.mjs" render --kind plan \
      --in "$BROWSER_OUT" --issue "$issue_num" --sha "$probe_sha" --evidence-dir "$run_dir/evidence" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" --out "$run_dir/section.md" \
      --json-out "$run_dir/render.json" 2>>"$LOG_FILE"); then
    log "ERROR: rendering #$issue_num's plan probe report failed (output kept in $run_dir)"
    browser_record_result malformed
    [[ "$attempts" -lt "$FACTORY_PLAN_PROBE_MAX_ATTEMPTS" ]] \
      || plan_probe_end "$issue_num" "failed:runner" --run-dir "$run_dir"
    return 2
  fi
  status=$(echo "$render_json" | jq -r '.status // "malformed"' 2>/dev/null || echo "malformed")
  verdict=$(echo "$render_json" | jq -r '.verdict // "none"' 2>/dev/null || echo "none")
  log "Issue #$issue_num: plan probe browser run finished (browser=$status verdict=$verdict; evidence in $run_dir)"
  case "$status" in
    unavailable|auth-expired)
      # The operator's to fix: refunded, retried until the probe's deadline,
      # when housekeeping ends it with the headers it has.
      browser_record_result "$status"
      plan_probe attempt --issue "$issue_num" --op refund >>"$LOG_FILE" || true
      return 2
      ;;
    malformed)
      browser_record_result malformed
      [[ "$attempts" -lt "$FACTORY_PLAN_PROBE_MAX_ATTEMPTS" ]] \
        || plan_probe_end "$issue_num" "failed:runner" --run-dir "$run_dir"
      return 2
      ;;
    signin-failed)
      # The probe's own result, not the browser's health: a spike that changes
      # the middleware or auth can stop the sign-in link working.
      ;;
    *) browser_record_result "$status" ;;
  esac
  plan_probe_end "$issue_num" reported --browser "$status" --verdict "$verdict" \
    --run-dir "$run_dir" --section "$run_dir/section.md"
  return 0
}

# Code-review stage: review a green In Review PR and post each finding as an
# inline review thread, plus one marked summary comment.
#
# Like intest_handoff this is COMMENTARY, not a state transition — the card is
# still In Review when it runs and stays there. Every failure path degrades to
# "no review this SHA" and NEVER bumps the retry budget or blocks the card: a PR
# whose review failed is still a green, testable PR, and the next head SHA gets
# another attempt. The SHA is recorded on both success and non-session-limit
# failure so a persistently failing review can't re-run every tick forever.
#
# The summary comment carries `<!-- drafto-factory-code-review -->`. That marker
# is what pr_has_marker() checks to confirm the review actually posted — the
# model's own directive line is not trusted for that.
#
# It also keeps the comment inside the `<!-- drafto-factory` family that
# owner_comments_since() filters out. That exclusion is NOT load-bearing today:
# owner_comments_since is only ever fed fetch_issue_comments (ISSUE comments),
# while this summary is posted with `gh pr comment` onto the PR — different
# number, the two never meet. It matters only if the summary ever moves to the
# issue, or that helper is ever pointed at PR comments; the Mac mini's gh
# identity is OWNER, so either change without the marker would make the In Test
# sweep read the factory's own review as operator feedback.
#
# $1 issue, $2 pr-num, $3 pr obj, $4 head sha, $5 changed files.
review_stage() {
  local issue_num="$1" pr_num="$2" pr_obj="$3" head_sha="$4" diff_files="$5"
  local issue_record comments_json plan_json pr_diff file_stats bundle claude_input
  local review_mode out_file start_iso exit_code=0

  # Every DETERMINISTIC failure below records the SHA before returning. Skipping
  # the record would leave lastReviewSha != headRefOid forever: the caller
  # `continue`s after every review attempt, so the card would retry the same
  # doomed review every five minutes, never reach In Test, never bump attempts
  # and never reach Blocked — a silent stall visible only as a WARNING in the
  # log. Recording degrades to "this commit goes unreviewed", which is the right
  # trade for a commentary stage. Only a session limit (transient) skips it.
  if [[ ! -f "$REVIEW_PROMPT_FILE" ]]; then
    log "WARNING: review prompt missing ($REVIEW_PROMPT_FILE); skipping review for #$issue_num"
    review_record_sha "$issue_num" "$head_sha"
    return 0
  fi
  if ! issue_record=$(fetch_issue_record "$issue_num"); then
    log "WARNING: fetch_issue_record failed for #$issue_num (review); skipping"
    review_record_sha "$issue_num" "$head_sha"
    return 0
  fi
  comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE" || echo "[]")
  [[ -n "$comments_json" ]] || comments_json="[]"
  plan_json=$(extract_plan_comment "$comments_json")
  [[ -n "$plan_json" ]] || plan_json="null"
  # The file listing is fetched every time, whatever the diff's size: the
  # bundle, not bash, decides whether the reviewer gets the diff inline or this
  # list. `gh pr diff` fails with HTTP 406 on a diff over 300 files or 20,000
  # lines; the listing still works then, so that PR is reviewed from the list.
  pr_diff=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto 2>>"$LOG_FILE" || echo "")
  # A listing cut short by a failed page is dropped, not half-used.
  file_stats=""
  if ! file_stats=$(pr_file_stats "$pr_num"); then file_stats=""; fi
  if [[ -z "$pr_diff" && -z "$file_stats" ]]; then
    log "WARNING: empty diff for PR #$pr_num; skipping review"
    review_record_sha "$issue_num" "$head_sha"
    return 0
  fi

  if ! bundle=$(build_review_bundle "$issue_record" "$plan_json" "$pr_obj" "$pr_diff" \
      "$diff_files" "$head_sha" "$file_stats"); then
    log "ERROR: build_review_bundle failed for #$issue_num; skipping review"
    review_record_sha "$issue_num" "$head_sha"
    return 0
  fi
  review_mode=$(printf '%s' "$bundle" | jq -r '.reviewDiffMode // "inline"' 2>/dev/null || echo "inline")
  if [[ "$review_mode" == "file-list" ]]; then
    log "Issue #$issue_num: PR #$pr_num's diff is too large to send inline; reviewing in file-list mode ($(printf '%s' "$bundle" | jq -r '(.prFileStats | length) + (.prFileStatsOmitted // 0)' 2>/dev/null || echo '?') files)"
  fi

  claude_input=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
    "$(cat "$REVIEW_PROMPT_FILE")" "$bundle")
  log "Invoking claude for #$issue_num (code review of PR #$pr_num @ ${head_sha:0:12}, cap ${REVIEW_TIMEOUT_SEC}s, effort=$FACTORY_PLAN_EFFORT, model=${FACTORY_MODEL:-opus[1m]})"
  out_file=$(mktemp -t factory-agent-review.XXXXXX)
  start_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  # Read-only stage: runs in the factory checkout on main, no worktree, no slot.
  # The prompt goes in on stdin, not argv, as in run_browser_task: an inline
  # diff of up to 200 KB or a long file list would otherwise ride in one argv
  # element, and exec fails with E2BIG once the whole prompt passes ARG_MAX.
  ( cd "$REPO_ROOT" && printf '%s' "$claude_input" | CLAUDE_CALL_TIMEOUT_SEC="$REVIEW_TIMEOUT_SEC" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p --dangerously-skip-permissions --effort "$FACTORY_PLAN_EFFORT" --no-chrome --strict-mcp-config --model "${FACTORY_MODEL:-opus[1m]}" ) \
      >"$out_file" 2>>"$LOG_FILE" || exit_code=$?

  if [[ $exit_code -ne 0 ]]; then
    [[ $exit_code -eq 124 ]] && log "WARNING: claude timed out reviewing PR #$pr_num for #$issue_num" \
      || log "ERROR: claude exited $exit_code reviewing PR #$pr_num for #$issue_num"
    cat "$out_file" >>"$LOG_FILE" 2>/dev/null || true
    # A session limit pauses the whole factory and does NOT record the SHA, so
    # the review is retried once the limit resets rather than skipped for good.
    if [[ $exit_code -ne 124 ]] && check_session_limit "$REPO_ROOT" "$start_iso"; then
      rm -f "$out_file"
      pause_for_session_limit
      return 0
    fi
    rm -f "$out_file"
    review_record_sha "$issue_num" "$head_sha"
    return 0
  fi
  cat "$out_file" >>"$LOG_FILE"
  followup_file_from_output "$issue_num" review "$out_file"
  rm -f "$out_file"

  # Trust the marker, not the model's word: the summary comment either exists or
  # it doesn't. Without it we still record the SHA (no retry storm) but say so.
  if pr_has_marker "$pr_num" "drafto-factory-code-review"; then
    log "Issue #$issue_num: code review posted for PR #$pr_num @ ${head_sha:0:12}"
  else
    log "WARNING: issue #$issue_num: review run produced no summary comment on PR #$pr_num"
  fi
  review_record_sha "$issue_num" "$head_sha"
  return 0
}

# Bound the review-thread fix loop.
#
# A CI-failure loop is self-limiting: `fixed` means the check should now pass, so
# the loop ends when CI goes green. A THREAD loop has no such floor — the fix
# pushes a new commit, the new head SHA earns a fresh review, that review can
# find something new, and `fixed`/`noop` never bump the retry budget. Left alone
# a card could cycle forever, spending a Claude call every five minutes.
#
# So: when this iteration was driven by open review threads (not failing CI),
# spend one attempt. FACTORY_MAX_ATTEMPTS then caps the conversation and the
# existing exhaustion path parks the card in Blocked for a human. Attempts reset
# on the In Test promotion, so a card that converges pays nothing lasting.
#
# One exemption (ADR-0036): a pass whose open threads are ALL CodeRabbit CLI
# findings from the latest CLI run is free. Without it the gap-fill lane would
# eat the review budget — bot fix, Claude fix, CLI fix, re-review fix, CLI #2 fix
# is five passes, which was the whole budget until ADR-0076 raised it to 10, and
# still half of it, spent on doing exactly what the lane exists for.
# The exemption is itself bounded, so the termination guarantee above still
# holds: coderabbit-cli.mjs grants at most ONE free pass per CLI run (keyed on
# crLastCoveredSha, recorded as crCliFreePassSha), a card gets at most
# FACTORY_CR_CLI_MAX_RUNS_PER_CARD runs, and a thread counts as a CLI finding only
# when the owner identity posted it with the finding marker — a public commenter
# can't forge one to dodge the budget. Any free-pass failure spends the attempt.
#
# Reads THREAD_COUNT / FAILING / ISSUE_NUM / REVIEW_THREADS from the enclosing
# --watch loop.
watch_bound_thread_loop() {
  [[ "${THREAD_COUNT:-0}" -gt 0 && "${FAILING:-0}" -eq 0 ]] || return 0
  if echo "${REVIEW_THREADS:-[]}" | node "$SCRIPT_DIR/lib/coderabbit-cli.mjs" free-pass \
      --issue "$ISSUE_NUM" --state-file "$STATE_FILE" 2>>"$LOG_FILE" \
      | jq -e '.exempt == true' >/dev/null 2>&1; then
    log "Issue #$ISSUE_NUM: all open threads are CodeRabbit CLI findings from the latest CLI run; free pass, no attempt spent"
    return 0
  fi
  log "Issue #$ISSUE_NUM: review-thread fix pass; spending one attempt to bound the loop"
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# Record the head SHA the review stage last ran against, so --watch reviews each
# SHA exactly once. Silently no-ops on an empty SHA.
review_record_sha() {
  local issue_num="$1" head_sha="$2"
  [[ -n "$head_sha" ]] || return 0
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" \
    lastReviewSha "$head_sha" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# Print PR <pr-num>'s changed files as `status<TAB>path<TAB>additions<TAB>
# deletions` lines, from the REST files endpoint, paginated. That endpoint lists
# up to 3000 files and never refuses a large diff, where `gh pr diff` (with or
# without --name-only) fails with HTTP 406 on a diff over 300 files or 20,000
# lines, and `gh pr view --json files` stops at 100. Same call as
# claimedVersions in lib/migration-renumber.mjs. Non-zero when the call fails.
pr_file_stats() {
  local pr_num="$1"
  gh api --paginate "repos/JakubAnderwald/drafto/pulls/$pr_num/files" \
    --jq '.[]|[.status,.filename,.additions,.deletions]|@tsv' 2>>"$LOG_FILE"
}

# Does PR <pr-num>'s conversation carry <marker>? The PR-comment analogue of
# issue_has_marker (the review summary lands on the PR, not the issue).
pr_has_marker() {
  local pr_num="$1" marker="$2"
  gh pr view "$pr_num" --repo JakubAnderwald/drafto --json comments \
    --jq "[.comments[]? | select((.body // \"\") | contains(\"$marker\"))] | length" 2>/dev/null \
    | grep -qE '^[1-9]'
}

# Print the UNRESOLVED review threads on <pr-num> as a JSON array of
# {id, path, line, isOutdated, comments:[{body, author:{login}}]}; "[]" on any
# failure (transient API error must not be read as "no findings" by a caller
# that gates on emptiness — callers that block on this check for a query failure
# separately via the exit status).
#
# This is the only place the factory reads review-comment TEXT. `gh pr view
# --json comments` returns PR-conversation comments only, so before this every
# inline finding — CodeRabbit's included — was invisible to the fix loop.
#
# Replaces the old resolve_review_threads(), which force-resolved every thread
# without reading one, immediately before the merge. That silently defeated the
# repo's required_conversation_resolution rule: findings were cleared, not
# addressed. Threads are now answered and resolved by the watcher (see
# factory-watch-prompt.md) and merely VERIFIED empty at the Approved gate.
fetch_review_threads() {
  local pr_num="$1"
  local threads_json
  threads_json=$(gh api graphql -f owner=JakubAnderwald -f repo=drafto -F number="$pr_num" \
    -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:20){nodes{body author{login}}}}}}}}' \
    2>>"$LOG_FILE") || return 1
  [[ -n "$threads_json" ]] || return 1
  echo "$threads_json" | jq -c '
    [ .data.repository.pullRequest.reviewThreads.nodes[]?
      | select(.isResolved == false)
      | { id: .id, path: (.path // ""), line: .line,
          isOutdated: (.isOutdated // false),
          comments: [ .comments.nodes[]? | { body: (.body // ""), author: { login: (.author.login // "") } } ] } ]' \
    2>/dev/null || return 1
}

# Collect a finished background CodeRabbit CLI review (ADR-0036): post its
# findings as threads, record coverage, remove its worktree, free the ledger's
# single in-flight slot. All of that lives in coderabbit-cli.mjs; this wrapper
# only guarantees the lane can never take the tick down with it — any failure is
# a WARNING and the in-flight run is simply looked at again next tick.
#
# Deliberately NOT gated on FACTORY_CR_CLI: a run started before the knob was
# flipped off still owns a worktree and the in-flight slot, and must be reaped.
# Switching the lane off is a kill switch, not a drain. coderabbit-cli.mjs reads
# the exported FACTORY_CR_CLI itself and, when it isn't "1", terminates a
# still-running run (SIGTERM to its process group) and discards a finished one's
# results: nothing is posted, no coverage is recorded, the worktree is removed
# and the slot freed. Posting anyway would open threads on a PR whose card may
# already be In Test, and --release would bounce it back for a re-approval.
#
# The module's last stdout line is {state: idle|starting|running|overdue|done|
# lost|terminated|error|…, …} ("terminated": a still-running run stopped because
# its PR head moved on or the PR closed; logged below). It exits 0 even when it
# caught its own exception (state "error"), so that case is flagged here; a
# non-zero exit is a usage error or a hard crash.
cr_cli_housekeeping() {
  local out state reaped discarded
  if ! out=$(node "$SCRIPT_DIR/lib/coderabbit-cli.mjs" housekeeping --state-file "$STATE_FILE" \
      --repo-root "$REPO_ROOT" --run-root "$CR_CLI_RUN_ROOT" --dry-run "${DRY_RUN:-0}" 2>>"$LOG_FILE"); then
    log "WARNING: CodeRabbit CLI housekeeping failed (non-fatal; retried next tick)"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  [[ -n "$out" ]] || return 0
  state=$(echo "$out" | jq -r '.state // ""' 2>/dev/null || echo "")
  reaped=$(echo "$out" | jq -r '((.reaped.worktrees // []) + (.reaped.runDirs // [])) | length' 2>/dev/null || echo "0")
  [[ -n "$reaped" ]] || reaped="0"
  # The kill switch reports the run it just terminated under that run's poll
  # state ("running"), marked discarded:"lane-off" — that tick must be logged.
  discarded=$(echo "$out" | jq -r '.discarded // ""' 2>/dev/null || echo "")
  case "$state" in
    # This runs every 5-minute tick, lane on or off: idle and still-running ticks
    # would otherwise write ~288 identical lines a day and bury the ones that
    # matter. A tick that reaped or discarded something is still worth a line.
    idle|starting|running)
      if [[ "$reaped" == "0" && -z "$discarded" ]]; then
        return 0
      fi
      ;;
    error)
      log "WARNING: CodeRabbit CLI housekeeping error (non-fatal; retried next tick): $out"
      return 0
      ;;
  esac
  # Anything else (a run collected, killed, lost, or output we can't parse) is
  # logged as-is.
  log "CodeRabbit CLI housekeeping: $out"
  return 0
}

# Decide whether a converged In Review card may leave for In Test yet, as far as
# CodeRabbit coverage of <head-sha> goes (ADR-0036). Returns 1 to HOLD the card
# (the caller `continue`s) and 0 to PROMOTE, setting CR_NOTE to a one-line
# "CodeRabbit did not review <sha>" note when the SHA goes out uncovered.
#
# Fails OPEN: a crash, a missing module or unparseable output promotes. The lane
# adds coverage; it must never be the reason a green, reviewed card is stuck.
# A fail-open promotion still sets CR_NOTE, to "CodeRabbit coverage of <sha12>
# unknown (lane error)": nobody knows whether that commit was reviewed, and the
# tester should be told. The wording matches the note coderabbit-cli.mjs returns
# when its own gate throws, so both failure layers read the same.
#
# $1 issue, $2 pr-num, $3 head sha.
cr_lane_gate() {
  local issue_num="$1" pr_num="$2" head_sha="$3" out action reason
  local lane_error_note="CodeRabbit coverage of ${head_sha:0:12} unknown (lane error)"
  CR_NOTE=""
  if ! out=$(node "$SCRIPT_DIR/lib/coderabbit-cli.mjs" gate --issue "$issue_num" --pr "$pr_num" \
      --sha "$head_sha" --state-file "$STATE_FILE" --repo-root "$REPO_ROOT" \
      --run-root "$CR_CLI_RUN_ROOT" --dry-run "${DRY_RUN:-0}" 2>>"$LOG_FILE"); then
    log "WARNING: issue #$issue_num: CodeRabbit lane gate failed; promoting without it (fail open)"
    CR_NOTE="$lane_error_note"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  action=$(echo "$out" | jq -r '.action // ""' 2>/dev/null || echo "")
  if [[ "$action" != "hold" && "$action" != "promote" ]]; then
    log "WARNING: issue #$issue_num: CodeRabbit lane gate gave no usable decision; promoting (fail open)"
    CR_NOTE="$lane_error_note"
    return 0
  fi
  reason=$(echo "$out" | jq -r '.reason // ""' 2>/dev/null || echo "")
  log "Issue #$issue_num: CodeRabbit lane → $action ($reason)"
  [[ "$action" == "hold" ]] && return 1
  CR_NOTE=$(echo "$out" | jq -r '.note // ""' 2>/dev/null || echo "")
  return 0
}

# Print the CodeRabbit coverage note for <head-sha> as recorded in state
# (ADR-0036), or nothing. For a hand-off that is NOT the promotion: the In Test
# sweep re-writes a scenario whenever intestCommentSha lags the head — e.g. the
# tick died between transition_status and the comment — and without this that
# re-write would silently drop the "did not review" note the promotion carried.
#
# coderabbit-cli.mjs prints a note only when the recorded coverage is for exactly
# this SHA and is an uncovered kind, and never writes state, so a commit pushed
# after the promotion can't inherit an older commit's note. A fail-open "coverage
# unknown (lane error)" note is never recorded and so can't be rebuilt here.
#
# Commentary, so it never fails the caller (whose stdout it is): a crash or
# garbled output means no note, logged via logerr to keep the value clean.
#
# $1 issue, $2 head sha.
cr_coverage_note() {
  local issue_num="$1" head_sha="$2" out
  [[ -n "$head_sha" ]] || return 0
  if ! out=$(node "$SCRIPT_DIR/lib/coderabbit-cli.mjs" note --issue "$issue_num" --sha "$head_sha" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    logerr "WARNING: issue #$issue_num: CodeRabbit coverage note lookup failed; handing off without it"
    return 0
  fi
  printf '%s\n' "$out" | tail -1 \
    | jq -r 'if type == "object" and (.note | type) == "string" then .note else "" end' 2>/dev/null \
    || true
}

# ── Pre-In-Test verification, the Testing column (ADR-0053) ────────────────
# A converged In Review card stops in Testing before In Test. Entry
# (verify_enter) writes the scenario and dispatches betas there, so they start
# while the lanes run; the Testing sweep (verify_sweep, between the In Review
# loop and the In Test sweep) asks verify-decide.mjs what each card needs next
# and carries it out: start a round, work the lanes, wait, hand the commit back
# to In Review, or promote to In Test with one deterministic report
# (verify-report.mjs). Verification is evidence, never a gate (ADR-0035): the
# hold cap bounds every stay and a FAIL verdict never changes the action.
#
# Seams for the lane waves: verify_lane_states reads each lane's result for the
# head; verify_work_lanes starts or polls the lanes; verify_stop_lanes kills a
# lane whose card leaves Testing. VERIFY_BUILT_LANES lists the lanes that
# exist (all three are built): a lane missing from it reads skipped:not-built,
# so it never holds a Testing card. The shell lane runs detached
# (verify_shell_*); the browser lane (verify_browser_*) queues a candidate for
# --browser, where browser_run's verify kind records its result; the device
# lane (verify_device_*, ADR-0106) runs detached too, and holds the card until
# its run is over, up to FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN (ADR-0113).
VERIFY_DIR="$LOG_DIR/verify"
VERIFY_BUILT_LANES="shell,browser,device"
VERIFY_COLUMN_READY=""  # per-tick cache: "" unknown, 1 ready, 0 not ready

# Can a card be moved into Testing at all? The board needs the Testing option
# (set-status throws on an unknown one and the card would stay put) and the
# repo the status:testing label (gh --add-label refuses a label the repo lacks,
# so the swap would fail and the card keep its In Review label). Checked once
# per tick and cached; logged once when not ready. Either check failing reads
# as "not ready": the card goes to In Test as before, which is always safe.
# Never call this from a command substitution: the cache would die with the
# subshell. It logs with logerr only, so a caller's stdout stays clean.
verify_column_ready() {
  if [[ -z "$VERIFY_COLUMN_READY" ]]; then
    VERIFY_COLUMN_READY=0
    if ! node "$SCRIPT_DIR/lib/factory-project.mjs" has-status-option --name Testing \
        >/dev/null 2>>"$LOG_FILE"; then
      logerr "WARNING: verification is on but the board has no Testing column (or the lookup failed); cards go straight to In Test this tick (runbook: Pre-In-Test verification)"
    elif ! gh api "repos/JakubAnderwald/drafto/labels/status:testing" --silent \
        >/dev/null 2>>"$LOG_FILE"; then
      logerr "WARNING: verification is on but the repo has no status:testing label (or the lookup failed); cards go straight to In Test this tick (run scripts/setup-factory-labels.sh)"
    else
      VERIFY_COLUMN_READY=1
    fi
  fi
  [[ "$VERIFY_COLUMN_READY" == "1" ]]
}

# verify_switched_on <labels> — is verification on for a card with these
# labels? The switch, then the canary label (when one is set). <labels> is the
# board item's comma list (a JSON array is accepted too). No lookup at all.
verify_switched_on() {
  local labels="${1:-}"
  [[ "$FACTORY_VERIFY" == "1" ]] || return 1
  if [[ "$labels" == "["* ]]; then
    labels=$(echo "$labels" | jq -r 'map(tostring) | join(",")' 2>/dev/null || echo "")
  fi
  [[ -z "$FACTORY_VERIFY_ONLY_LABEL" || ",$labels," == *",$FACTORY_VERIFY_ONLY_LABEL,"* ]]
}

# verify_wanted <issue> <labels> — may this card be moved INTO Testing?
# Switched on for it, and the column ready. With the switch off it returns
# before any lookup, so the off path costs nothing. The Testing sweep asks only
# verify_switched_on: a card already in Testing keeps its round even when this
# tick's column lookup failed, instead of being drained as "verification off".
verify_wanted() {
  verify_switched_on "${2:-}" && verify_column_ready
}

# verify_target_status <issue> <head-sha> <labels> — where a card that is ready
# for a human goes next: Testing (exit 0) when it is to be verified and
# <head-sha> has no posted report yet; In Test (exit 1) otherwise: verification
# off or not wanted, or this commit was already verified and reported (e.g. a
# revision that changed nothing). No stdout: callers branch on the status and
# never run it in a subshell, where the column cache would be lost.
verify_target_status() {
  local issue_num="$1" head_sha="$2" labels="${3:-}" report_sha
  [[ -n "$head_sha" ]] || return 1
  verify_wanted "$issue_num" "$labels" || return 1
  report_sha=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.verifyReportSha // ""' 2>/dev/null || echo "")
  [[ "$report_sha" != "$head_sha" ]]
}

# Is <lane> (shell|browser|device) in FACTORY_VERIFY_LANES? The device lane
# also needs FACTORY_VERIFY_DEVICE=1 (ADR-0106).
verify_lane_enabled() {
  [[ ",$FACTORY_VERIFY_LANES," == *",$1,"* ]] || return 1
  [[ "$1" != "device" || "${FACTORY_VERIFY_DEVICE:-0}" == "1" ]]
}

# verify_sha_value <record> <sha> — the "<x>" of a "<sha>:<x>" state record when
# it belongs to <sha>, else nothing. verify_sha_count reads a "<sha>:<count>"
# counter the same way, 0 for another commit or an unreadable record.
verify_sha_value() {
  local record="$1" sha="$2"
  [[ -n "$sha" && "$record" == "$sha:"* ]] && printf '%s' "${record#"$sha":}"
  return 0
}
verify_sha_count() {
  local n
  n=$(verify_sha_value "$1" "$2")
  [[ "$n" =~ ^(0|[1-9][0-9]*)$ ]] || n=0
  echo "$n"
}

# verify_device_lane_applies <stage> <platforms-json> — "true" when a Testing
# card's device lane will run and so hold it (ADR-0113): the stage is
# `testing`, the lane is on and built, and the platforms include mobile.
# "false" otherwise. For the scenario's timing sentence only; the lane itself
# decides (device-lane.mjs's applicability check). Stdout is the value.
verify_device_lane_applies() {
  if [[ "$1" == "testing" ]] && verify_lane_enabled device \
      && [[ ",${VERIFY_BUILT_LANES:-}," == *",device,"* ]] \
      && [[ "$(echo "${2:-}" | jq -r '.mobile // false' 2>/dev/null)" == "true" ]]; then
    echo true
  else
    echo false
  fi
}

# verify_lane_states <state-json> <head-sha> <enabled 0|1> — the lanes' states
# for <head-sha> as {"shell":…,"browser":…,"device":…}, the SHA stripped (the tokens
# verify-report.mjs renders). A lane's own record for this head wins; without
# one it is skipped:verification-off when verification is off,
# skipped:lane-off when FACTORY_VERIFY_LANES leaves it out, skipped:not-built
# until its wave lands, and `none` (still to run) otherwise. A device record
# still waiting (deferred:<why>, retry:<why>) reads skipped:lane-off while the
# device lane is switched off. Stdout is the value.
verify_lane_states() {
  local state_json="$1" head_sha="$2" enabled="$3" lane field rec state out='{}'
  for lane in shell browser device; do
    case "$lane" in
      shell) field=verifyShell ;;
      browser) field=verifyBrowser ;;
      device) field=verifyDevice ;;
    esac
    rec=$(echo "$state_json" | jq -r --arg f "$field" '.[$f] // ""' 2>/dev/null || echo "")
    state=$(verify_sha_value "$rec" "$head_sha")
    # A lane-off / not-built device record (written by rounds before ADR-0113)
    # is re-derived from the settings, as for the other lanes.
    if [[ "$lane" == "device" && ( "$state" == "skipped:lane-off" || "$state" == "skipped:not-built" ) ]]; then
      state=""
    fi
    # The device lane switched off mid-round (FACTORY_VERIFY_DEVICE=0, or
    # device left out of FACTORY_VERIFY_LANES): verify_device_work returns at
    # once, so nothing works a deferred:<why> or retry:<why> record any more,
    # and kept as it is it would hold the card to the device ceiling. It
    # reads skipped:lane-off instead. A run already going (`running`) still
    # holds the card until housekeeping records how it ended.
    if [[ "$lane" == "device" && "$enabled" == "1" && -n "$state" && "$state" != "running" ]] \
        && ! verify_state_terminal "$state" && ! verify_lane_enabled device; then
      state="skipped:lane-off"
    fi
    if [[ -z "$state" ]]; then
      if [[ "$enabled" != "1" ]]; then
        state="skipped:verification-off"
      elif ! verify_lane_enabled "$lane"; then
        state="skipped:lane-off"
      elif [[ ",$VERIFY_BUILT_LANES," != *",$lane,"* ]]; then
        state="skipped:not-built"
      else
        state="none"
      fi
    fi
    out=$(echo "$out" | jq -c --arg l "$lane" --arg s "$state" '.[$l] = $s' 2>/dev/null || echo "$out")
  done
  echo "$out"
}

# verify_cr_note <issue> <head-sha> <state-json> — the CodeRabbit coverage note
# (ADR-0036) for the report and the Testing-stage scenario. The note the card
# carried into Testing is kept in verifyCrNote ("<sha>:<note>") because the
# report goes out on a later tick and a fail-open "coverage unknown (lane
# error)" note is recorded nowhere else; for any other commit it is rebuilt
# from the lane's state, as the In Test sweep does. Stdout is the value.
verify_cr_note() {
  local issue_num="$1" head_sha="$2" state_json="$3" rec
  rec=$(echo "$state_json" | jq -r '.verifyCrNote // ""' 2>/dev/null || echo "")
  if [[ -n "$head_sha" && "$rec" == "$head_sha:"* ]]; then
    printf '%s\n' "${rec#"$head_sha":}"
    return 0
  fi
  if [[ "${FACTORY_CR_CLI:-0}" == "1" ]]; then
    cr_coverage_note "$issue_num" "$head_sha"
  fi
}

# verify_begin_round <issue> <head-sha> <cr-note> <state-json> — start the
# card's round for <head-sha>: the SHA, the hold-cap clock and the coverage
# note. lastFeedbackAt is set only when the card has none: it is the
# consumed-feedback high-water mark, and moving it would swallow a comment the
# implementer hasn't seen. Attempts and the CodeRabbit run cap are NOT reset
# here but at the promotion to In Test, so a card that keeps bouncing between
# Testing and In Review still spends its fix budget and ends in Blocked (#463).
verify_begin_round() {
  local issue_num="$1" head_sha="$2" cr_note="$3" state_json="$4" now hwm
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifySha "$head_sha" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyStartedAt "$now" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyCrNote "$head_sha:$cr_note" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  hwm=$(echo "$state_json" | jq -r '.lastFeedbackAt // ""' 2>/dev/null || echo "")
  if [[ -z "$hwm" || "$hwm" == "null" ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastFeedbackAt "$now" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
}

# verify_prepare <issue> <pr> <pr-obj> <pr-view> <head-sha> <diff-files>
#   <platforms> <cr-note> <state-json>
# What a Testing card needs before (and while) its lanes run, all idempotent so
# the sweep can call it every tick: learn how earlier beta lanes ended and
# re-arm failed ones, dispatch any beta lane missing for this commit, and write
# the scenario (Testing wording) if there is none for this commit yet. The same
# steps the In Test sweep runs, moved earlier so builds start sooner (amends
# ADR-0030's timing). <platforms> are the plain ones and drive the betas; the
# scenario is written with scenario_platforms, the verification variant once
# the round has started, so a packages/shared/-only PR gets the ### Web section
# its browser lane walks (ADR-0053, 5C).
verify_prepare() {
  local issue_num="$1" pr_num="$2" pr_obj="$3" pr_view="$4" head_sha="$5" diff_files="$6"
  local platforms="$7" cr_note="$8" state_json="$9" beta scenario_sha scenario_plats
  intest_check_lane_outcomes "$issue_num" "$head_sha" "$pr_num" || true
  beta=$(intest_dispatch_betas "$issue_num" "$pr_num" "$head_sha" "$platforms" 2>>"$LOG_FILE" \
    || echo '{"dispatched":[],"skipped":[],"manualCommands":[]}')
  [[ -n "$beta" ]] || beta='{"dispatched":[],"skipped":[],"manualCommands":[]}'
  scenario_sha=$(echo "$state_json" | jq -r '.intestCommentSha // ""' 2>/dev/null || echo "")
  if [[ "$scenario_sha" == "$head_sha" ]]; then
    return 0
  fi
  scenario_plats=$(scenario_platforms "$issue_num" "$head_sha" "$diff_files" "$platforms")
  INTEST_STAGE=testing intest_handoff "$issue_num" "$pr_num" "$pr_obj" "$(pr_preview_url "$pr_view")" \
    "$(pr_failing_advisory "$pr_view")" "$head_sha" "$diff_files" "$scenario_plats" "$beta" "$cr_note" || true
}

# verify_enter <item-id> <issue> <pr> <pr-obj> <pr-view> <head-sha>
#   <diff-files> <platforms> <cr-note>
# In Review → Testing, at the slot where today's In Test promotion sits. Advance
# first (ADR-0030): the card must reach Testing even if the scenario writer
# fails. Returns 1 only when the move itself failed, so the caller falls
# through to the In Test promotion exactly as it would without verification.
verify_enter() {
  local item_id="$1" issue_num="$2" pr_num="$3" pr_obj="$4" pr_view="$5" head_sha="$6"
  local diff_files="$7" platforms="$8" cr_note="${9:-}" state_json
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would move #$issue_num to Testing to verify ${head_sha:0:12} before In Test, write the Testing-stage scenario and dispatch betas"
    return 0
  fi
  if ! transition_status "$item_id" "$issue_num" "Testing"; then
    log "WARNING: couldn't move #$issue_num to Testing; promoting it straight to In Test as before"
    return 1
  fi
  log "Issue #$issue_num: → Testing (verifying ${head_sha:0:12} before In Test, ADR-0053)"
  state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")
  verify_begin_round "$issue_num" "$head_sha" "$cr_note" "$state_json"
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastWatchAt \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  verify_prepare "$issue_num" "$pr_num" "$pr_obj" "$pr_view" "$head_sha" "$diff_files" \
    "$platforms" "$cr_note" "$state_json"
  return 0
}

# Seam: start or poll the verification lanes for one card. The shell lane
# starts here (verify_shell_work: verify-lane.mjs start when its state for
# <head-sha> isn't terminal); the browser lane queues its
# `verify:<issue>:<pr>:<sha>` candidate for --browser (verify_browser_work);
# the device lane starts here too (verify_device_work: device-lane.mjs start).
# Commentary like the rest of the stage: it must never fail the tick. Args:
# <issue> <pr> <head-sha> <platforms-json> <lane-states-json>, where the
# platforms are the verification variant (VERIFY_LANE_PLATFORMS: a
# packages/shared/ change counts as web, with webViaShared).
verify_work_lanes() {
  verify_shell_work "$@" || true
  verify_browser_work "$@" || true
  verify_device_work "$@" || true
  return 0
}

# verify_release_lanes <issue> <head-sha> <lanes-json> <released-json> — the
# shell and browser lanes verify-decide.mjs released at the hold cap while the
# device lane holds the card (`released`, on work-lanes or on a ci-pending or
# threads-unknown wait, ADR-0113): stop each one and record the state the cap
# gives it, so it is terminal from now on, as it would be had the card been
# promoted then. Sets VERIFY_RELEASED_LANES to <lanes-json> with those states,
# for verify_work_lanes. A global, not stdout: a command substitution would
# run verify_browser_stop in a subshell, where its edit to
# VERIFY_BROWSER_CANDIDATES is lost. It logs with logerr all the same, so
# nothing it writes can end up in a caller's captured value. Commentary like
# the rest of the stage: never fails the tick.
VERIFY_RELEASED_LANES=""
verify_release_lanes() {
  local issue_num="$1" head_sha="$2" lanes="$3" released="${4:-}" lane st
  VERIFY_RELEASED_LANES="$lanes"
  [[ -n "$released" && "$released" != "{}" && "$released" != "null" ]] || return 0
  for lane in shell browser; do
    st=$(echo "$released" | jq -r --arg l "$lane" '.[$l] // ""' 2>/dev/null || echo "")
    [[ "$st" == skipped:* ]] || continue
    if [[ "$DRY_RUN" -eq 1 ]]; then
      logerr "DRY-RUN: would release #$issue_num's $lane lane at the hold cap ($st)"
      continue
    fi
    case "$lane" in
      shell)
        verify_shell_stop "$issue_num" "$head_sha" hold-cap >/dev/null 2>&1 || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyShell "$head_sha:$st" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      browser)
        verify_browser_stop "$issue_num" "$head_sha" hold-cap || true
        verify_browser_record "$issue_num" "$head_sha" "$st" >/dev/null 2>&1 || true
        ;;
    esac
    logerr "Issue #$issue_num: $lane lane released at the hold cap ($st); the device lane still holds the card"
    lanes=$(echo "$lanes" | jq -c --arg l "$lane" --arg s "$st" '.[$l] = $s' 2>/dev/null || echo "$lanes")
  done
  VERIFY_RELEASED_LANES="$lanes"
  return 0
}

# Seam: stop whatever lane is still running for <issue> because its card is
# leaving Testing: a hand-back, or a promotion that didn't wait for every lane
# (hold cap, feedback, verification off). Called on every exit, so a no-op when
# nothing runs. verify_shell_stop kills the shell lane here; housekeeping also
# kills a run whose card left Testing, so this is the prompt path, not the only
# one. verify_browser_stop drops the card's browser candidate (a browser run is
# never in flight while --watch runs). verify_device_stop stops a device run
# for a hand-back, feedback, verification off or the device lane's ceiling
# (hold-cap); a promotion with every lane done has no run left to stop. No run
# carries on into In Test (ADR-0113). Args: <issue> <head-sha> <reason>.
verify_stop_lanes() {
  verify_shell_stop "$@" || true
  verify_browser_stop "$@" || true
  verify_device_stop "$@" || true
  return 0
}

# ── The shell lane (ADR-0053, Wave 5A) ─────────────────────────────────────
# A detached, guarded `--no-chrome` claude session in its own worktree of the
# PR head (scripts/lib/verify-lane.mjs, scripts/lib/verify-guard.mjs, prompt
# scripts/factory-verify-prompt.md): targeted tests, the scenario's command
# steps, the macOS --preflight, and API checks on the preview through the
# preview-curl wrapper. Like the CodeRabbit CLI lane (ADR-0036) it never blocks
# the tick: verify_shell_work starts it, verify_shell_housekeeping (top of
# --watch) collects it, verify_shell_stop kills it. Its claude call lives in
# node, never here.

# verify_shell_work <issue> <pr> <head-sha> <platforms-json> <lane-states-json>
# Start the shell lane for <head-sha> unless its state is already terminal.
# A refusal becomes a lane state where waiting can't help or the report should
# say why (attempts spent → skipped:attempts; a missing tool → unavailable:…;
# memory, disk, another card's run, a pause → deferred:…, which stays pending
# and reads as skipped:<why> if the hold cap comes first); anything else
# (a preview or scenario still on its way, a moved head, a failed start) is
# simply tried again next tick. Never fails the tick; logs only under
# --dry-run.
verify_shell_work() {
  local issue_num="$1" pr_num="$2" head_sha="$3" platforms="${4:-}" lanes="${5:-}"
  local state out started reason rec
  [[ -n "$platforms" ]] || platforms='{}'
  [[ -n "$lanes" ]] || lanes='{}'
  verify_lane_enabled shell || return 0
  [[ ",$VERIFY_BUILT_LANES," == *",shell,"* ]] || return 0
  state=$(echo "$lanes" | jq -r '.shell // "none"' 2>/dev/null || echo "none")
  case "${state%%:*}" in
    reported|timeout|unavailable|stale-branch|no-preview|skipped) return 0 ;;
  esac
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would start the verification shell lane for #$issue_num at ${head_sha:0:12}"
    return 0
  fi
  if ! out=$(node "$SCRIPT_DIR/lib/verify-lane.mjs" start --issue "$issue_num" --pr "$pr_num" \
      --sha "$head_sha" --platforms "$platforms" --state-file "$STATE_FILE" \
      --repo-root "$REPO_ROOT" --run-root "$VERIFY_DIR" --prompt-file "$VERIFY_PROMPT_FILE" \
      --account-file "$FACTORY_BROWSER_ACCOUNT_FILE" \
      --signin-key-file "$FACTORY_BROWSER_SIGNIN_KEY_FILE" --signin-lease-file "$SIGNIN_LEASE_FILE" \
      --effort "${FACTORY_PLAN_EFFORT:-xhigh}" --model "${FACTORY_MODEL:-opus[1m]}" \
      --install-timeout-sec "${INSTALL_TIMEOUT_SEC:-600}" \
      --min-free-disk-gb "${FACTORY_MIN_FREE_DISK_GB:-3}" 2>>"$LOG_FILE"); then
    log "WARNING: issue #$issue_num: the verification shell lane couldn't be started (non-fatal; retried next tick)"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  started=$(echo "$out" | jq -r '.started // false' 2>/dev/null || echo "false")
  if [[ "$started" == "true" ]]; then
    log "Issue #$issue_num: verification shell lane started for ${head_sha:0:12}: $out"
    return 0
  fi
  reason=$(echo "$out" | jq -r '.reason // ""' 2>/dev/null || echo "")
  case "$reason" in
    attempts) rec="skipped:attempts" ;;
    memory|disk|busy|lane-paused) rec="deferred:$reason" ;;
    factory-paused) rec="deferred:paused" ;;
    claude-missing|pnpm-missing|curl-missing|perl-missing|nice-missing|prompt-missing) rec="unavailable:$reason" ;;
    *) rec="" ;;
  esac
  # A deferral never hides an earlier attempt's outcome: a retry:<why> left by
  # the last run says more than why this start had to wait.
  if [[ "$state" == retry:* && "$rec" == deferred:* ]]; then
    rec=""
  fi
  if [[ -n "$rec" && "$state" != "$rec" ]]; then
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyShell "$head_sha:$rec" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  fi
  case "$reason" in
    running|preview-wait|scenario-wait|hold-cap-near) ;;
    *) log "Issue #$issue_num: verification shell lane not started (${reason:-no reason}${rec:+ → $rec}): $out" ;;
  esac
  return 0
}

# verify_shell_stop <issue> <head-sha> <reason> — stop <issue>'s shell run, if
# one is in flight (the card is leaving Testing). Its attempt is refunded.
verify_shell_stop() {
  local issue_num="$1" head_sha="${2:-}" reason="${3:-stop}" out state
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  if ! out=$(node "$SCRIPT_DIR/lib/verify-lane.mjs" stop --issue "$issue_num" --sha "$head_sha" \
      --reason "$reason" --state-file "$STATE_FILE" --repo-root "$REPO_ROOT" \
      --run-root "$VERIFY_DIR" 2>>"$LOG_FILE"); then
    log "WARNING: issue #$issue_num: stopping the verification shell lane failed; housekeeping reaps it"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  state=$(echo "$out" | jq -r '.state // ""' 2>/dev/null || echo "")
  if [[ "$state" == "stopped" ]]; then
    log "Issue #$issue_num: verification shell lane stopped ($reason): $out"
  elif [[ "$state" == "error" ]]; then
    log "WARNING: issue #$issue_num: stopping the verification shell lane: $out"
  fi
  return 0
}

# verify_shell_housekeeping — top of every --watch tick, like
# cr_cli_housekeeping and NOT gated on FACTORY_VERIFY: a run started before the
# switch was flipped off still owns a worktree and the lane's slot, and the
# module winds it down itself. Collects a finished run (records verifyShell),
# kills an overdue one or one whose head moved, PR closed or card left
# Testing, and reaps old worktrees and run dirs. A run that ended on a Claude
# session limit comes back with sessionLimit: the factory is paused the same
# way every other claude call pauses it, and VERIFY_SESSION_LIMITED tells
# --watch to end the tick.
verify_shell_housekeeping() {
  local out state reaped reset followup fissue
  VERIFY_SESSION_LIMITED=0
  if ! out=$(node "$SCRIPT_DIR/lib/verify-lane.mjs" housekeeping --state-file "$STATE_FILE" \
      --repo-root "$REPO_ROOT" --run-root "$VERIFY_DIR" --dry-run "${DRY_RUN:-0}" 2>>"$LOG_FILE"); then
    log "WARNING: verification shell-lane housekeeping failed (non-fatal; retried next tick)"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  [[ -n "$out" ]] || return 0
  state=$(echo "$out" | jq -r '.state // ""' 2>/dev/null || echo "")
  reaped=$(echo "$out" | jq -r '((.reaped.worktrees // []) + (.reaped.runDirs // []) + (.reaped.privateDirs // [])) | length' 2>/dev/null || echo "0")
  [[ -n "$reaped" ]] || reaped="0"
  reset=$(echo "$out" | jq -r '.sessionLimit.resetAt // ""' 2>/dev/null || echo "")
  case "$state" in
    # Every tick, lane on or off: stay quiet unless something happened.
    idle|starting|running)
      [[ "$reaped" == "0" ]] && return 0
      ;;
    error)
      log "WARNING: verification shell-lane housekeeping error (non-fatal; retried next tick): $out"
      return 0
      ;;
  esac
  log "Verification shell lane: $out"
  followup=$(echo "$out" | jq -r '.followup // ""' 2>/dev/null || echo "")
  fissue=$(echo "$out" | jq -r '.issue // ""' 2>/dev/null || echo "")
  if [[ -n "$followup" && "$fissue" =~ ^[0-9]+$ ]]; then
    followup_file_from_output "$fissue" verify "$followup"
  fi
  if [[ -n "$reset" && "${DRY_RUN:-0}" -eq 0 ]]; then
    SESSION_LIMIT_RESET_AT="$reset"
    SESSION_LIMIT_REASON=$(echo "$out" | jq -r '.sessionLimit.reason // ""' 2>/dev/null || echo "")
    pause_for_session_limit
    VERIFY_SESSION_LIMITED=1
  fi
  return 0
}

# ── The browser lane (ADR-0053, Wave 5B) ───────────────────────────────────
# The browser runner's `verify` kind (ADR-0051): verify_browser_work queues a
# candidate, --browser runs it (browser_run verify), verify_browser_record and
# verify_browser_finish keep its result. There is still exactly one claude call
# with --chrome, run_browser_task.

# verify_state_terminal <state> — is a lane state (SHA stripped) final for its
# commit? The same kinds verify-decide.mjs counts as done (TERMINAL_KINDS
# there); anything else still has work to do: "none" and "", the shell lane's
# running, retry:<why> and deferred:<why>, the browser lane's
# waiting-preview:<iso>.
verify_state_terminal() {
  case "${1%%:*}" in
    reported|timeout|unavailable|stale-branch|no-preview|skipped) return 0 ;;
    *) return 1 ;;
  esac
}

# verify_browser_work <issue> <pr> <head-sha> <platforms-json> <lane-states-json>
# The browser lane's part of working the lanes. For a web card whose lane has
# no result for this commit yet, queue a `verify` candidate: --browser runs it
# after --release (browser_run verify), because a Chrome session must never hold
# up the tick or a merge (ADR-0051). <platforms-json> is the verification
# variant (verify_platforms_of), so "web" covers a diff that touches apps/web/
# or packages/shared/, which the web app imports (ADR-0053, 5C). What can be
# settled here, without Chrome, ends the lane at once instead of leaving it to
# the hold cap: a diff that reaches the web app through neither
# (skipped:not-web) and a runner whose verify kind is off (skipped:browser-off).
# Platforms that couldn't be read ({}) wait for the next tick. A lane switched
# off or not built does nothing, like verify_shell_work (verify_lane_states
# already reads it as skipped:lane-off / skipped:not-built). browser_run's
# verify kind re-checks no platform: it runs the scenario's ### Web section,
# which the Testing-stage scenario has for the same variant (verify_prepare).
verify_browser_work() {
  local issue_num="$1" pr_num="$2" head_sha="$3" platforms="$4" lanes="$5" st web
  verify_lane_enabled browser || return 0
  [[ ",$VERIFY_BUILT_LANES," == *",browser,"* ]] || return 0
  st=$(echo "$lanes" | jq -r '.browser // "none"' 2>/dev/null || echo "none")
  if verify_state_terminal "$st"; then
    return 0
  fi
  web=$(echo "$platforms" | jq -r 'if type == "object" and has("web") then (.web | tostring) else "unknown" end' \
    2>/dev/null || echo "unknown")
  case "$web" in
    true) ;;
    false)
      verify_browser_record "$issue_num" "$head_sha" "skipped:not-web" || true
      return 0
      ;;
    *)
      log "Issue #$issue_num: PR #$pr_num's platforms are unknown this tick; the browser lane waits"
      return 0
      ;;
  esac
  if ! browser_kind_enabled verify; then
    verify_browser_record "$issue_num" "$head_sha" "skipped:browser-off" || true
    return 0
  fi
  [[ "$issue_num" =~ ^[0-9]+$ && "$pr_num" =~ ^[0-9]+$ && "$head_sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  case " ${VERIFY_BROWSER_CANDIDATES:-} " in
    *" verify:$issue_num:"*) ;;
    *) VERIFY_BROWSER_CANDIDATES="${VERIFY_BROWSER_CANDIDATES:+$VERIFY_BROWSER_CANDIDATES }verify:$issue_num:$pr_num:$head_sha" ;;
  esac
  if [[ "$(echo "$platforms" | jq -r '.webViaShared // false' 2>/dev/null)" == "true" ]]; then
    log "Issue #$issue_num: browser lane queued for --browser (${head_sha:0:12}; web via packages/shared/)"
  else
    log "Issue #$issue_num: browser lane queued for --browser (${head_sha:0:12})"
  fi
  return 0
}

# verify_browser_stop <issue> <head-sha> <reason> — the browser lane's part of
# stopping the lanes. A verify run is synchronous inside --browser, which never
# overlaps --watch (the loop runs the modes one after another), so no run is
# ever in flight when this is called; stopping means not starting one: drop the
# card's candidate if this tick queued it. --browser re-checks the column and
# the round before it runs anything anyway.
verify_browser_stop() {
  local issue_num="$1" c out=""
  for c in ${VERIFY_BROWSER_CANDIDATES:-}; do
    [[ "$c" == "verify:$issue_num:"* ]] || out="${out:+$out }$c"
  done
  VERIFY_BROWSER_CANDIDATES="$out"
  return 0
}

# verify_browser_record <issue> <head-sha> <state> [<run-dir>] — the browser
# lane's result for <head-sha> as verify_lane_states reads it
# (verifyBrowser="<sha>:<state>"), written with its run dir. The dir is always
# written first, empty when no session ran: verify_compose_report attaches
# verifyBrowserRunDir to any record for the head, so an older run's dir must
# never sit beside a newer result (a dir written without its state is never
# read). Returns 1 when the state itself couldn't be written, so a caller never
# acts on a result that isn't there. Nothing in a dry run.
verify_browser_record() {
  local issue_num="$1" head_sha="$2" st="$3" run_dir="${4:-}"
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyBrowserRunDir "$run_dir" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  if ! node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyBrowser "$head_sha:$st" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
    log "WARNING: couldn't record #$issue_num's browser lane result for ${head_sha:0:12} ($st); the lane stays open"
    return 1
  fi
  log "Issue #$issue_num: browser lane for ${head_sha:0:12}: $st"
  return 0
}

# verify_browser_finish <issue> <head-sha> <state> <run-dir> — record the result
# of a verify run that got a browser session, but only while the run still
# belongs to the card's round: the round still for <head-sha> and the card
# still in Testing. A session can take FACTORY_BROWSER_TIMEOUT_SEC, and a card
# dragged out of Testing meanwhile keeps no result (the evidence stays in
# <run-dir>), so the In Test run can still report on the commit. Returns 0 when
# it recorded the result for a card the board shows in Testing, 2 when it
# recorded it although the board couldn't be read (the round check passed; the
# caller then doesn't claim the commit for the browser runner, so the In Test
# run stays possible), and 1 when it recorded nothing.
verify_browser_finish() {
  local issue_num="$1" head_sha="$2" st="$3" run_dir="${4:-}" items n confirmed=0
  if [[ "$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" --state-file "$STATE_FILE" \
      2>>"$LOG_FILE" | jq -r '.verifySha // ""' 2>/dev/null)" != "$head_sha" ]]; then
    log "Issue #$issue_num: its verification round moved on during the browser run; not recording $st (evidence in $run_dir)"
    return 1
  fi
  if items=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items --status "Testing" 2>>"$LOG_FILE"); then
    n=$(echo "$items" | jq --argjson n "$issue_num" '[.[] | select(.issueNumber == $n)] | length' 2>/dev/null || echo "")
    if [[ "$n" == "0" ]]; then
      log "Issue #$issue_num: left Testing during the browser run; not recording $st (evidence in $run_dir)"
      return 1
    fi
    [[ ! "$n" =~ ^[1-9][0-9]*$ ]] || confirmed=1
  fi
  [[ "$confirmed" -eq 1 ]] \
    || log "WARNING: couldn't check that #$issue_num is still in Testing; recording its browser lane result anyway"
  verify_browser_record "$issue_num" "$head_sha" "$st" "$run_dir" || return 1
  [[ "$confirmed" -eq 1 ]] || return 2
  return 0
}

# verify_browser_preview_wait <issue> <head-sha> <state-json> — the verify lane
# found no successful preview deployment of <head-sha>. The wait is counted
# from the lane's first miss, kept in its state as the non-terminal
# waiting-preview:<iso>, not from the round's start: a round can start while CI
# is still running, well before the lane is first queued. After
# FACTORY_VERIFY_PREVIEW_WAIT_MIN the lane ends as no-preview. (A GitHub error
# never gets here: preview_url_for_sha returns 2 for it, and the run just waits.)
verify_browser_preview_wait() {
  local issue_num="$1" head_sha="$2" state_json="$3" st
  st=$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyBrowser // ""' 2>/dev/null)" "$head_sha")
  if [[ "$st" != waiting-preview:* ]]; then
    verify_browser_record "$issue_num" "$head_sha" "waiting-preview:$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    return
  fi
  [[ "$(iso_age_min "${st#waiting-preview:}")" -ge "$FACTORY_VERIFY_PREVIEW_WAIT_MIN" ]] || return 0
  log "Issue #$issue_num: still no successful Vercel preview deployment for ${head_sha:0:12} ${FACTORY_VERIFY_PREVIEW_WAIT_MIN} min after the browser lane first looked; it ends without a run"
  verify_browser_record "$issue_num" "$head_sha" "no-preview"
}

# verify_browser_unclaim <issue> <head-sha> <state-json> — the verification
# report can't carry the browser lane's result for <head-sha>: the minimal
# notice went out instead, or posting it was given up. When that result is what
# claimed the commit for the browser runner (browserRunSha), release it, so the
# In Test run reports on the commit after all (the fallback). A commit an In
# Test run claimed itself (skipped:already-run) keeps its claim.
verify_browser_unclaim() {
  local issue_num="$1" head_sha="$2" state_json="$3" st
  [[ -n "$head_sha" && "$DRY_RUN" -eq 0 ]] || return 0
  [[ "$(echo "$state_json" | jq -r '.browserRunSha // ""' 2>/dev/null)" == "$head_sha" ]] || return 0
  st=$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyBrowser // ""' 2>/dev/null)" "$head_sha")
  case "$st" in
    reported|reported:*|stale-branch) ;;
    *) return 0 ;;
  esac
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" browserRunSha "" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  log "Issue #$issue_num: the verification report can't show the browser lane's result for ${head_sha:0:12}; the In Test browser run will report instead if the PR touches apps/web/ (a packages/shared/-only PR has no In Test run)"
  return 0
}

# verify_browser_preflight_reason <preflight-word> — the lane-state reason for a
# failed browser-health.mjs preflight (verify-report.mjs reads each as a
# sentence).
verify_browser_preflight_reason() {
  case "$1" in
    chrome-not-running) echo "chrome-not-running" ;;
    disabled:*) echo "runner-disabled" ;;
    account-*) echo "account" ;;
    signin-key-*) echo "signin-key" ;;
    *) echo "preflight" ;;
  esac
}

# ── The device lane (ADR-0106) ─────────────────────────────────────────────
# scripts/lib/device-lane.mjs: a node supervisor builds a dev-backed app from
# the PR head and runs the repo's Maestro flows on a headless Android emulator
# and an iOS simulator, one at a time. No claude session touches a device.
# Like the shell lane it never blocks the tick: verify_device_work starts it,
# verify_device_housekeeping (top of --watch) collects it, verify_device_stop
# stops it. A run holds its Testing card until it is over, up to
# FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN (ADR-0113): the verification report then
# carries its results and screenshots, and a promotion at that ceiling stops
# it. Only an on-demand run (the factory-device-run label on an In Test card,
# or a card dragged out of Testing by hand) posts its results as a follow-up
# comment (device_post_followup). Nothing here moves a card, and nothing is
# posted for a commit that is no longer the PR head.

# The device lane's ledger (device-lane.mjs ledgerPath): {inFlight, attempts,
# last: {<issue>: {sha, runId, runDir, state, finishedAt}}}. It exists once the
# lane has started a run, so its absence means there is nothing to collect.
verify_device_ledger() {
  printf '%s\n' "$REPO_ROOT/logs/factory/device/ledger.json"
}

# verify_device_record <issue> <head-sha> <state> [<run-dir>] — the device
# lane's state for <head-sha> as verify_lane_states reads it
# (verifyDevice="<sha>:<state>"). A new run's dir goes in the same write
# (verifyDeviceRunDir, one factory:set-issue-fields), so a run is never
# recorded without its dir or the other way round; a failed write is tried
# once more. A state recorded without one (a deferral, a refusal) keeps the
# last run's dir, so its results stay readable. Nothing reads a dir blindly:
# verify_compose_report passes it only for a state that has a run, the
# renderer ignores a device-output.json for another commit, and
# verify_device_collect matches the ledger's run dir exactly (a run the record
# never reached is adopted from the ledger: verify_device_work,
# verify_device_collect). Returns 1 when the state couldn't be written.
# Nothing in a dry run.
verify_device_record() {
  local issue_num="$1" head_sha="$2" st="$3" run_dir="${4:-}" try
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  local -a fields=(verifyDevice "$head_sha:$st")
  [[ -z "$run_dir" ]] || fields+=(verifyDeviceRunDir "$run_dir")
  for try in 1 2; do
    if node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-fields "$issue_num" "${fields[@]}" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
      break
    fi
    if [[ "$try" -eq 2 ]]; then
      log "WARNING: couldn't record #$issue_num's device lane state for ${head_sha:0:12} ($st)"
      return 1
    fi
  done
  log "Issue #$issue_num: device lane for ${head_sha:0:12}: $st"
  return 0
}

# verify_device_state_from_run <issue> <head-sha> <state> <run-dir> — did the
# run in <run-dir> produce the device lane's <state> for <head-sha>? `running`
# is only ever written by a start, with its run's dir. Any other state must be
# how the ledger's last run for <issue> ended (verify_device_outcome_state),
# for that commit and that dir; a refusal recorded later beside the kept dir
# (unavailable:no-account, …) isn't. Exit 0 yes, 1 no.
verify_device_state_from_run() {
  local issue_num="$1" head_sha="$2" st="$3" run_dir="$4" ledger last
  [[ "$st" != "running" ]] || return 0
  ledger=$(verify_device_ledger)
  [[ -f "$ledger" ]] || return 1
  last=$(jq -c --arg i "$issue_num" '.last[$i] // {}' "$ledger" 2>/dev/null || echo "{}")
  [[ "$(echo "$last" | jq -r '.sha // ""' 2>/dev/null)" == "$head_sha" \
    && "$(echo "$last" | jq -r '.runDir // ""' 2>/dev/null)" == "$run_dir" ]] || return 1
  [[ "$(verify_device_outcome_state "$(echo "$last" | jq -r '.state // ""' 2>/dev/null)")" == "$st" ]]
}

# verify_device_report_posted <issue> <head-sha> — the verification report for
# <head-sha> is on the issue. If it showed the device run's finished results
# (verify_compose_report's report-composed.pending in the round's run dir), mark
# them as reported, so the follow-up isn't posted as well (verify_device_collect).
verify_device_report_posted() {
  local issue_num="$1" head_sha="$2" run_dir
  run_dir=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" --state-file "$STATE_FILE" \
    2>>"$LOG_FILE" | jq -r '.verifyDeviceRunDir // ""' 2>/dev/null || echo "")
  [[ -n "$run_dir" && -f "$run_dir/report-composed.pending" ]] || return 0
  [[ "$(head -1 "$run_dir/report-composed.pending" 2>/dev/null)" == "$head_sha" ]] || return 0
  mv "$run_dir/report-composed.pending" "$run_dir/report-composed" 2>>"$LOG_FILE" || true
  return 0
}

# verify_device_report_retry_pending <issue> <sha> <run-dir> <state-json> — a
# report composed for <sha> showing this run's finished results
# (report-composed.pending) couldn't be posted, and verify_report_retry will
# try it again: its saved body still carries them, so the follow-up must wait
# for it rather than post the same results first. Fails once the report is
# posted (verify_device_report_posted then leaves report-composed and the run
# is recorded :in-report), the body is gone or the retries are spent.
verify_device_report_retry_pending() {
  local issue_num="$1" sha="$2" run_dir="$3" state_json="$4" body_file n
  [[ -f "$run_dir/report-composed.pending" ]] || return 1
  [[ "$(head -1 "$run_dir/report-composed.pending" 2>/dev/null)" == "$sha" ]] || return 1
  [[ "$(echo "$state_json" | jq -r '.verifyReportSha // ""' 2>/dev/null)" != "$sha" ]] || return 1
  body_file="$VERIFY_DIR/report-$issue_num-$sha.md"
  [[ -s "$body_file" ]] || return 1
  n=$(verify_sha_count "$(echo "$state_json" | jq -r '.verifyReportPosts // ""' 2>/dev/null || echo "")" "$sha")
  [[ "$n" -lt "$VERIFY_REPORT_POST_MAX" ]]
}

# verify_device_scenario_file <issue> <head-sha> — the In Test scenario's mobile
# sections for <head-sha> (device-lane.mjs scenario-file: the factory's OWNER
# scenario comment with this exact full-SHA marker, never the fallback; only
# its iOS, Android and mobile `###` sections) in a mode-600 temp file under the
# device lane's log dir. Prints the file's path, or nothing (and leaves no
# file) when there are no such sections or the comments can't be read: the
# repo flows run without them. The caller passes it to `start
# --scenario-file`, which copies the sections into the run, then removes it.
# Only with FACTORY_DEVICE_SCENARIO=1 (read by device-lane.mjs too): off, it
# fetches nothing and prints nothing, so the lane runs exactly as without it.
verify_device_scenario_file() {
  local issue_num="$1" head_sha="$2" dir file comments_json
  [[ "${FACTORY_DEVICE_SCENARIO:-0}" == "1" ]] || return 0
  dir="$(dirname "$(verify_device_ledger)")"
  mkdir -p "$dir" 2>>"$LOG_FILE" || return 0
  comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || return 0
  file=$(umask 077 && mktemp "$dir/scenario-${issue_num}-XXXXXX" 2>>"$LOG_FILE") || return 0
  if printf '%s' "$comments_json" | node "$SCRIPT_DIR/lib/device-lane.mjs" scenario-file \
      --sha "$head_sha" --out "$file" >/dev/null 2>>"$LOG_FILE" && [[ -s "$file" ]]; then
    printf '%s\n' "$file"
  else
    rm -f "$file"
  fi
  return 0
}

# verify_device_work <issue> <pr> <head-sha> <platforms-json> <lane-states-json>
# Start the device lane for <head-sha> (device-lane.mjs start --trigger
# testing) unless its state is terminal or a run is already going. Only a PR
# that changes the mobile app runs it: <platforms-json> is the verification
# variant, whose mobile is true for apps/mobile/ or packages/shared/
# (derive-platforms); anything else ends the lane as skipped:not-applicable at
# once, without a lookup, so a web card is never held by another card's run.
# device-lane.mjs re-checks with the device plan (a change only under
# apps/mobile/store/ is not applicable either). A deferral (deferred:busy,
# beta-build, memory, disk) is tried again next tick, like the shell lane's;
# a refusal that waiting can't fix ends the lane. Never fails the tick.
verify_device_work() {
  local issue_num="$1" pr_num="$2" head_sha="$3" platforms="${4:-}" lanes="${5:-}"
  local state mobile out started reason rec run_dir scenario_file
  local scenario_args=()
  [[ -n "$platforms" ]] || platforms='{}'
  [[ -n "$lanes" ]] || lanes='{}'
  verify_lane_enabled device || return 0
  [[ ",$VERIFY_BUILT_LANES," == *",device,"* ]] || return 0
  state=$(echo "$lanes" | jq -r '.device // "none"' 2>/dev/null || echo "none")
  verify_state_terminal "$state" && return 0
  # A run is going: housekeeping records how it ended.
  [[ "$state" != "running" ]] || return 0
  # A run for this very commit already holds the lane, but its start was never
  # recorded (the tick ended between `start` and the write): adopt it rather
  # than start another (a stopping one is left to housekeeping).
  if [[ "$DRY_RUN" -eq 0 && -f "$(verify_device_ledger)" ]]; then
    run_dir=$(jq -r --arg i "$issue_num" --arg s "$head_sha" \
      '.inFlight // {} | select(.issue == $i and .sha == $s and (.stopping // null) == null)
       | .runDir // ""' "$(verify_device_ledger)" 2>>"$LOG_FILE" || echo "")
    if [[ -n "$run_dir" ]]; then
      log "Issue #$issue_num: the device run in flight for ${head_sha:0:12} wasn't recorded; adopting it ($run_dir)"
      verify_device_record "$issue_num" "$head_sha" "running" "$run_dir" || true
      return 0
    fi
  fi
  mobile=$(echo "$platforms" | jq -r 'if type == "object" and has("mobile") then (.mobile | tostring) else "unknown" end' \
    2>/dev/null || echo "unknown")
  case "$mobile" in
    true) ;;
    false)
      verify_device_record "$issue_num" "$head_sha" "skipped:not-applicable" || true
      return 0
      ;;
    *)
      # Recorded: a pending state, so the lane holds the card until the
      # platforms can be read (or the ceiling), and the report says why.
      if [[ "$state" != "deferred:platforms-unknown" && "$state" != retry:* ]]; then
        log "Issue #$issue_num: PR #$pr_num's platforms are unknown this tick; the device lane waits"
        verify_device_record "$issue_num" "$head_sha" "deferred:platforms-unknown" || true
      fi
      return 0
      ;;
  esac
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would start the device lane for #$issue_num at ${head_sha:0:12}"
    return 0
  fi
  # The scenario's mobile sections, only with FACTORY_DEVICE_SCENARIO=1: then
  # they add platforms to the device plan and are the steps the lane's
  # sessions run. Off, no file (verify_device_scenario_file prints nothing).
  scenario_file=$(verify_device_scenario_file "$issue_num" "$head_sha")
  [[ -z "$scenario_file" ]] || scenario_args=(--scenario-file "$scenario_file")
  # ${arr[@]+...}: an empty array under `set -u` is an error on bash 3.2.
  if ! out=$(node "$SCRIPT_DIR/lib/device-lane.mjs" start --issue "$issue_num" --pr "$pr_num" \
      --sha "$head_sha" --trigger testing --repo-root "$REPO_ROOT" \
      ${scenario_args[@]+"${scenario_args[@]}"} 2>>"$LOG_FILE"); then
    [[ -z "$scenario_file" ]] || rm -f "$scenario_file"
    log "WARNING: issue #$issue_num: the device lane couldn't be started (non-fatal; retried next tick)"
    out='{"started":false,"reason":"start-error"}'
  fi
  [[ -z "$scenario_file" ]] || rm -f "$scenario_file"
  out=$(printf '%s\n' "$out" | tail -1)
  started=$(echo "$out" | jq -r '.started // false' 2>/dev/null || echo "false")
  if [[ "$started" == "true" ]]; then
    run_dir=$(echo "$out" | jq -r '.runDir // ""' 2>/dev/null || echo "")
    verify_device_record "$issue_num" "$head_sha" "running" "$run_dir" || true
    log "Issue #$issue_num: device lane started for ${head_sha:0:12}: $out"
    # Its screenshots are scanned with the OCR helper when the follow-up is
    # posted, from a --watch tick that never compiles it: build it now, in the
    # background, while the run takes its 45–90 minutes.
    evidence_ocr_provision || true
    return 0
  fi
  reason=$(echo "$out" | jq -r '.reason // ""' 2>/dev/null || echo "")
  case "$reason" in
    deferred:*) rec="$reason" ;;
    # A stop arrived while start attached its supervisor: the slot stays
    # reserved until housekeeping sees it exit. Waiting is all there is to do.
    stopped) rec="deferred:stopping" ;;
    attempts) rec="skipped:attempts" ;;
    not-applicable) rec="skipped:not-applicable" ;;
    account) rec="unavailable:no-account" ;;
    *-missing) rec="unavailable:$reason" ;;
    # Anything else (head-moved, pr-unreadable, fetch-failed, start-failed,
    # error, a non-zero exit) is tried again next tick, and recorded as a
    # deferral, which holds a Testing card like any pending state.
    *)
      if [[ "$reason" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]]; then
        rec="deferred:$reason"
      else
        rec="deferred:start-error"
      fi
      ;;
  esac
  # A deferral never hides an earlier attempt's outcome (retry:<why>).
  if [[ "$state" == retry:* && "$rec" == deferred:* ]]; then
    rec=""
  fi
  # Quiet while it keeps waiting for the same thing: one line per change.
  if [[ -n "$rec" && "$state" == "$rec" ]]; then
    return 0
  fi
  if [[ -n "$rec" ]]; then
    verify_device_record "$issue_num" "$head_sha" "$rec" || true
  fi
  log "Issue #$issue_num: device lane not started (${reason:-no reason}${rec:+ → $rec}): $out"
  return 0
}

# verify_device_stop <issue> <head-sha> <reason> — stop <issue>'s device run
# when the factory moves the card out of Testing or In Test for a reason that
# leaves the run without a reader: a hand-back (head-moved, ci-red,
# not-reviewed, threads), feedback (the card rolls back for a revision, from
# Testing or In Test), an In Test conflict hand-back (conflict) or
# verification switched off. Such a stop is retried if the card comes back on
# the same commit (verify_device_outcome_state); a run housekeeping stops for
# a card moved some other way (left-column) isn't. A promotion at the device
# lane's ceiling (hold-cap) or after a broken decision (decide-error) stops it
# too: no run carries on into In Test (ADR-0113), and the report says the lane
# didn't finish. Those two stop only the round's run: an on-demand run (the
# factory-device-run label, ADR-0106 decision 7) the promotion leaves alone,
# so it carries on into In Test and posts its follow-up. Housekeeping also
# stops a run whose head moved or whose card left Testing and In Test, so this
# is the prompt path. A no-op until the lane has ever run (no ledger).
verify_device_stop() {
  local issue_num="$1" reason="${3:-stop}" out state trigger
  case "$reason" in
    head-moved|ci-red|not-reviewed|threads|feedback|verification-off|conflict|hold-cap|decide-error) ;;
    *) return 0 ;;
  esac
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  [[ -f "$(verify_device_ledger)" ]] || return 0
  if [[ "$reason" == "hold-cap" || "$reason" == "decide-error" ]]; then
    trigger=$(jq -r --arg i "$issue_num" \
      '.inFlight // {} | select((.issue|tostring) == $i) | .trigger // ""' \
      "$(verify_device_ledger)" 2>>"$LOG_FILE" || echo "")
    if [[ "$trigger" == "on-demand" ]]; then
      log "Issue #$issue_num: device lane: the run in flight is on-demand; promotion ($reason) leaves it running, its follow-up posts when it ends"
      return 0
    fi
  fi
  if ! out=$(node "$SCRIPT_DIR/lib/device-lane.mjs" stop --issue "$issue_num" --reason "$reason" \
      --repo-root "$REPO_ROOT" 2>>"$LOG_FILE"); then
    log "WARNING: issue #$issue_num: stopping the device lane failed; housekeeping stops it"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  state=$(echo "$out" | jq -r '.state // ""' 2>/dev/null || echo "")
  if [[ "$state" == "stopped" ]]; then
    log "Issue #$issue_num: device lane stopped ($reason): $out"
  elif [[ "$state" == "stopping" ]]; then
    # The supervisor got SIGTERM and is shutting the devices down; housekeeping
    # finalises the slot (and escalates a wedged one) on a later tick.
    log "Issue #$issue_num: device lane stopping ($reason); housekeeping finalises it"
  elif [[ "$state" == "error" ]]; then
    log "WARNING: issue #$issue_num: stopping the device lane: $out"
  fi
  return 0
}

# verify_device_outcome_state <ledger-state> — a finished run's ledger state
# (device-lane.mjs classifyDeviceRun) as a lane state for verify-decide.mjs:
# done:<VERDICT> → reported:<verdict>; timeout[:<why>] (timeout:host-stall
# included) as is; failed:<why> →
# unavailable:<why>; unavailable[:<why>] as is; retry:<why> as is (a beta
# build or memory pressure made the run yield: refunded, started again later).
# A stop the factory itself made (verify_device_stop's reasons, and
# housekeeping's head-moved) → retry:stopped-<why>, not terminal, so a card
# that comes back to Testing on the same commit starts the lane again, like
# the shell lane's retry:stopped; its attempt was given back (device-lane.mjs
# REFUNDED_STOPS). Any other stop (by hand, a signal, the card dragged out of
# Testing and In Test) → skipped:stopped-<why>, terminal: an operator's stop
# sticks. Nothing for anything else. Stdout is the value.
verify_device_outcome_state() {
  local st="$1" v
  case "$st" in
    done:*)
      v=$(printf '%s' "${st#done:}" | tr '[:upper:]' '[:lower:]')
      printf 'reported:%s\n' "$v"
      ;;
    timeout|timeout:*|unavailable|unavailable:*|retry:*) printf '%s\n' "$st" ;;
    failed:*) printf 'unavailable:%s\n' "${st#failed:}" ;;
    stopped:head-moved|stopped:ci-red|stopped:not-reviewed|stopped:threads|stopped:feedback|stopped:verification-off|stopped:conflict)
      printf 'retry:stopped-%s\n' "${st#stopped:}"
      ;;
    # The card was promoted at the device lane's ceiling (ADR-0113): the
    # report already says the run didn't finish, so it is terminal.
    stopped:hold-cap|stopped:decide-error) printf 'skipped:%s\n' "${st#stopped:}" ;;
    stopped:*) printf 'skipped:stopped-%s\n' "${st#stopped:}" ;;
  esac
  return 0
}

# device_file_followup_issues <issue> <run-dir> — file the follow-up issues
# (ADR-0114) a device run's scenario sessions proposed: device-scenario.mjs
# keeps each one's block, secret-scanned, as followup-issue-<platform>.txt.
# Once per run ("followup-issues.done"); the markers stop a repeat filing
# anyway. Never fails the tick.
device_file_followup_issues() {
  local issue_num="$1" run_dir="$2" f acct
  [[ -e "$run_dir/followup-issues.done" ]] && return 0
  acct=$(verify_device_account_file "$run_dir")
  for f in "$run_dir"/followup-issue-*.txt; do
    [[ -f "$f" ]] || continue
    followup_file_from_output "$issue_num" device "$f" "$acct"
  done
  # A proposal the lane's own scan dropped: say so on the card, in the
  # filer's fixed words (the file holds nothing of the session's).
  for f in "$run_dir"/followup-rejected-*.txt; do
    [[ -f "$f" ]] || continue
    followup_note_rejected "$issue_num" device secret-scan
  done
  [[ "${DRY_RUN:-0}" -eq 1 ]] || : >"$run_dir/followup-issues.done" 2>>"$LOG_FILE" || true
  return 0
}

# verify_device_collect <issue> <sha> <run-id> <run-dir> <ledger-state> — one
# finished run from the ledger's `last`: record its outcome as the card's
# device lane state when it is the run the round is waiting for (the round's
# run dir, a state that isn't terminal yet), then post its follow-up comment
# once (deviceReportPosted="<sha>:<run-id>[:<why not>]"). A stopped or retried
# run posts nothing. The round's own run (verifySha = <sha>) is held while no
# verification report has been posted for <sha> and the card is in Testing or
# In Review (after a hand-back): that report carries its results. Once the
# report is posted showing them (verify_device_report_posted left
# "<run-dir>/report-composed") the run is recorded as ":in-report" and nothing
# more is posted. It holds too while that report was composed with them but
# couldn't be posted, and the In Test sweep's retry will post its saved body
# (verify_device_report_retry_pending). The hold is released, and the
# follow-up posted, by a report
# without them, by the card being anywhere else, or once
# FACTORY_VERIFY_HOLD_MAX_MIN + 60 minutes have passed since the run finished
# (<finished-at>); a head that moves releases it too, and device_post_followup
# then records it as stale. "<run-dir>/followup.done" says it is all settled,
# so the run costs no state read on later ticks. A run for the round's commit
# whose start never reached the record is adopted as the round's. The hold
# reads the card's board column (device_card_column), not its status:* label,
# which a drag by hand leaves behind. Never fails the tick.
verify_device_collect() {
  local issue_num="$1" sha="$2" run_id="$3" run_dir="$4" lstate="$5" finished_at="${6:-}"
  local state_json cur mapped posted rc round=0 pr_num column rec_dir vsha
  [[ "$issue_num" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ && -n "$run_id" && -n "$run_dir" ]] || return 0
  [[ -d "$run_dir" && ! -e "$run_dir/followup.done" ]] || return 0
  device_file_followup_issues "$issue_num" "$run_dir"
  if ! state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE") || [[ -z "$state_json" ]]; then
    return 0
  fi
  cur=$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyDevice // ""' 2>/dev/null)" "$sha")
  rec_dir=$(echo "$state_json" | jq -r '.verifyDeviceRunDir // ""' 2>/dev/null || echo "")
  vsha=$(echo "$state_json" | jq -r '.verifySha // ""' 2>/dev/null || echo "")
  # The ledger's latest run for the round's commit, but the record names
  # another dir and isn't waiting on a run: its start was never recorded (the
  # tick ended between `start` and the write). Adopt it, so its outcome is the
  # round's and the lane isn't started again on this commit.
  if [[ "$rec_dir" != "$run_dir" && "$vsha" == "$sha" && "$cur" != "running" ]] \
      && ! verify_state_terminal "${cur:-none}"; then
    log "Issue #$issue_num: device run $run_id for ${sha:0:12} was never recorded for the round; adopting it"
    rec_dir="$run_dir"
    cur="${cur:-none}"
  fi
  if [[ "$rec_dir" == "$run_dir" && "$vsha" == "$sha" ]]; then
    round=1
  fi
  if [[ -n "$cur" ]] && ! verify_state_terminal "$cur" && [[ "$rec_dir" == "$run_dir" ]]; then
    mapped=$(verify_device_outcome_state "$lstate")
    if [[ -n "$mapped" && "$mapped" != "$cur" ]]; then
      verify_device_record "$issue_num" "$sha" "$mapped" "$run_dir" || return 0
    fi
  fi
  posted=$(echo "$state_json" | jq -r '.deviceReportPosted // ""' 2>/dev/null || echo "")
  if [[ "$posted" != "$sha:$run_id" && "$posted" != "$sha:$run_id:"* ]]; then
    case "$lstate" in
      done:*|timeout|timeout:*|failed:*|unavailable|unavailable:*)
        if [[ "$round" -eq 1 ]]; then
          # The In Test sweep's report retry still carries these results: hold
          # for it while the card is in In Test (where that retry runs).
          if verify_device_report_retry_pending "$issue_num" "$sha" "$run_dir" "$state_json"; then
            column=$(device_card_column "$issue_num")
            [[ -n "$column" && "$column" != "In Test" ]] || return 0
          fi
          if [[ "$(echo "$state_json" | jq -r '.verifyReportSha // ""' 2>/dev/null)" == "$sha" ]]; then
            if [[ -e "$run_dir/report-composed" ]]; then
              log "Issue #$issue_num: device run $run_id's results went out in the verification report; no follow-up"
              verify_device_posted "$issue_num" "$sha:$run_id:in-report" || return 0
              : >"$run_dir/followup.done" 2>>"$LOG_FILE" || true
              return 0
            fi
          elif [[ "$(iso_age_min "$finished_at")" -lt $(( ${FACTORY_VERIFY_HOLD_MAX_MIN:-60} + 60 )) ]]; then
            # The round's report for this commit is still to come, and carries
            # them: hold, while the card is where that report comes from and
            # its head hasn't moved (then it never comes).
            column=$(device_card_column "$issue_num")
            if [[ -z "$column" || "$column" == "Testing" || "$column" == "In Review" ]]; then
              pr_num=$(jq -r '.pr // "" | tostring' "$run_dir/device-output.json" 2>/dev/null || echo "")
              rc=0
              [[ "$pr_num" =~ ^[1-9][0-9]*$ ]] && { device_pr_head_is "$pr_num" "$sha" || rc=$?; }
              [[ "$rc" -eq 1 ]] || return 0
            fi
          fi
        fi
        rc=0
        device_post_followup "$issue_num" "$run_dir" || rc=$?
        case "$rc" in
          0) ;;
          2) verify_device_posted "$issue_num" "$sha:$run_id:no-output" ;;
          *) return 0 ;;
        esac
        ;;
      stopped:*|retry:*)
        # A run the operator asked for (factory-device-run) that was cut off
        # posts no results: say so once, so the request doesn't vanish.
        if [[ "$(jq -r '.trigger // ""' "$run_dir/device-output.json" 2>/dev/null)" == "on-demand" ]]; then
          device_ondemand_cutoff_notice "$issue_num" "$sha" "$run_id" "$lstate" || return 0
        fi
        ;;
    esac
  fi
  : >"$run_dir/followup.done" 2>>"$LOG_FILE" || true
  return 0
}

# device_ondemand_cutoff_notice <issue> <sha> <run-id> <ledger-state> — an
# on-demand run ended without results (stopped by a hand-back, feedback, a
# moved head, a beta build that needed the machine…): one factory comment
# saying so, then deviceReportPosted="<sha>:<run-id>:cut-off". Returns 1 when
# the comment couldn't be posted (the next tick tries again).
device_ondemand_cutoff_notice() {
  local issue_num="$1" sha="$2" run_id="$3" why="${4#*:}"
  if ! printf '%s\n\n🏭 **Device lane:** the run you asked for with `%s` on `%s` was cut off before it finished (%s), so it has no results. Add the label again to run it once more.\n' \
      "<!-- drafto-factory-device-run -->" "$(device_run_label)" "${sha:0:12}" "$why" \
      | gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file - >>"$LOG_FILE" 2>&1; then
    log "WARNING: issue #$issue_num: couldn't post that the on-demand device run was cut off; the next tick tries again"
    return 1
  fi
  verify_device_posted "$issue_num" "$sha:$run_id:cut-off" || true
  log "Issue #$issue_num: the on-demand device run $run_id was cut off ($why); said so on the issue"
  return 0
}

# verify_device_posted <issue> <value> — record deviceReportPosted.
verify_device_posted() {
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$1" deviceReportPosted "$2" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1
}

# verify_device_housekeeping — top of every --watch tick, beside
# verify_shell_housekeeping, and like it NOT gated on FACTORY_VERIFY: a run
# started before the switch was flipped off still holds the devices. Runs
# device-lane.mjs housekeeping (collects a finished run, stops one whose head
# moved, PR closed or card left Testing and In Test, reaps a dead run's
# devices and old run dirs), then settles every finished run in the ledger
# (verify_device_collect). Does nothing at all until the lane is switched on
# or has run once (no ledger), so a factory without it never touches adb or
# simctl. Never fails the tick.
verify_device_housekeeping() {
  local ledger out state busy issue sha run_id run_dir lstate finished_at
  ledger=$(verify_device_ledger)
  [[ "${FACTORY_VERIFY_DEVICE:-0}" == "1" || -f "$ledger" ]] || return 0
  if ! out=$(node "$SCRIPT_DIR/lib/device-lane.mjs" housekeeping --repo-root "$REPO_ROOT" \
      --dry-run "${DRY_RUN:-0}" 2>>"$LOG_FILE"); then
    log "WARNING: device-lane housekeeping failed (non-fatal; retried next tick)"
    return 0
  fi
  out=$(printf '%s\n' "$out" | tail -1)
  state=$(echo "$out" | jq -r '.state // ""' 2>/dev/null || echo "")
  busy=$(echo "$out" | jq -r '(.reaped // {}) | ((.lock // false) or (.devices != null)
    or ((.runDirs // []) | length > 0) or ((.privateDirs // []) | length > 0))' 2>/dev/null || echo "false")
  case "$state" in
    idle|starting|running) [[ "$busy" != "true" ]] || log "Device lane: $out" ;;
    error) log "WARNING: device-lane housekeeping error (non-fatal; retried next tick): $out" ;;
    "") ;;
    *) log "Device lane: $out" ;;
  esac
  [[ "${DRY_RUN:-0}" -eq 0 && -f "$ledger" ]] || return 0
  # Unit-separated, not tab-separated: read folds runs of tabs, so an empty
  # field would shift the ones after it.
  while IFS=$'\x1f' read -r issue sha run_id run_dir lstate finished_at; do
    verify_device_collect "$issue" "$sha" "$run_id" "$run_dir" "$lstate" "$finished_at" || true
  done < <(jq -r '(.last // {}) | to_entries[] | select(.value | type == "object")
      | [.key, (.value.sha // ""), (.value.runId // ""), (.value.runDir // ""), (.value.state // ""),
         (.value.finishedAt // "")]
      | map(tostring) | join("\u001f")' "$ledger" 2>>"$LOG_FILE" || true)
  return 0
}

# device_card_column <issue> — the card's column on the board (Testing, In
# Review, In Test, or other for any other column, no column, or no card), read
# from the board itself (factory-project.mjs item-status): a drag by hand moves
# the card without touching its status:* label. Nothing when the board
# couldn't say, which is not the same as a confirmed move.
device_card_column() {
  local out status
  out=$(node "$SCRIPT_DIR/lib/factory-project.mjs" item-status --issue "$1" 2>>"$LOG_FILE") || return 0
  [[ -n "$out" ]] || return 0
  status=$(echo "$out" | jq -r 'if type == "object" then (.status // "") else "" end' 2>/dev/null) \
    || return 0
  case "$status" in
    Testing|"In Review"|"In Test") echo "$status" ;;
    *) echo "other" ;;
  esac
}

# The label an operator puts on a card in Testing or In Test to run the device
# lane on its PR head now (ADR-0106 decision 7). A comment can't do this: an
# owner comment on an In Test card is feedback and rolls the card back.
# device_run_label — prints the label's name. A function rather than a global,
# so every caller (and a harness that loads functions alone) sees the same one.
device_run_label() { echo "factory-device-run"; }

# device_run_label_remove <issue> — take the on-demand label off once it has
# been acted on. Returns 1 when GitHub refused (the next tick sees it again).
device_run_label_remove() {
  if gh issue edit "$1" --repo JakubAnderwald/drafto --remove-label "$(device_run_label)" \
      >>"$LOG_FILE" 2>&1; then
    return 0
  fi
  log "WARNING: removing $(device_run_label) from #$1 failed; the next tick tries again"
  return 1
}

# device_run_label_refuse <issue> <head-sha> <why> — the on-demand run can't
# happen: say so on the issue (a factory comment, so it is never read as
# feedback), record it, and take the label off. When the comment can't be
# posted, nothing is recorded and the label stays: the next tick says it again.
device_run_label_refuse() {
  local issue_num="$1" head_sha="$2" why="$3"
  if printf '%s\n\n🏭 **Device lane:** the run you asked for with `%s` can'"'"'t start: %s. Remove the cause and add the label again.\n' \
      "<!-- drafto-factory-device-run -->" "$(device_run_label)" "$why" \
      | gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file - >>"$LOG_FILE" 2>&1; then
    :
  else
    log "WARNING: issue #$issue_num: couldn't post why the on-demand device run can't start ($why); keeping $(device_run_label), the next tick tries again"
    return 1
  fi
  device_ondemand_request "$issue_num" "${head_sha:-none}:refused"
  device_run_label_remove "$issue_num" || true
  log "Issue #$issue_num: on-demand device run refused ($why)"
}

# device_ondemand_request <issue> <value> — record deviceRunRequest: what the
# factory-device-run label last led to. "<sha>:<run-id>" (started),
# "<sha>:<run-id>:label-stuck" (started, but the label wouldn't come off),
# "<sha>:waiting:<why>", "<sha>:round" (the Testing round runs it), or
# "<sha>:refused" / "none:refused" (refused before the head was known).
device_ondemand_request() {
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$1" deviceRunRequest "$2" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
}

# device_ondemand_wait <issue> <head-sha> <why> <previous-request> — the run
# can't start yet: keep the label, record and log the wait once per reason.
device_ondemand_wait() {
  [[ "$4" != "$2:waiting:$3" ]] || return 0
  device_ondemand_request "$1" "$2:waiting:$3"
  log "Issue #$1: on-demand device run waits ($3); the label stays and it's tried each tick"
}

# verify_device_ondemand_work — the factory-device-run label (ADR-0106
# decision 7). For each card in Testing or In Test carrying it, start the device
# lane on its PR head now, with one allowance past the per-commit attempt cap
# (--force-attempt), whatever FACTORY_VERIFY_DEVICE says: the operator asked.
#   - started: record deviceRunRequest="<sha>:<run-id>" and take the label off;
#     housekeeping posts the run's follow-up comment when it ends, or says it
#     was cut off (device_ondemand_cutoff_notice).
#   - the label wouldn't come off after a start: the next tick only retries the
#     removal (never a second forced run for the same label).
#   - a run for this head already going, or a Testing card whose verification
#     round runs the lane for this head anyway: take the label off.
#   - can't start yet (busy, a beta build, memory, disk, a stop settling, or a
#     transient git / GitHub / spawn failure): keep the label and try again
#     next tick, logging once per reason. A failed PR lookup waits too.
#   - can't happen (no account, a missing tool, no open PR, nothing the app is
#     built from changed): say why on the issue and take the label off.
# Honours the global pause and the per-card kill switches, skips support
# cards, never moves a card. Never fails the tick.
verify_device_ondemand_work() {
  local status items count idx item issue_num item_labels pr_obj pr_num view head_sha
  local ledger inflight out started reason run_id state_json prev st seen="," scenario_file
  local scenario_args=()
  [[ ",$VERIFY_BUILT_LANES," == *",device,"* ]] || return 0
  for status in "Testing" "In Test"; do
    if ! items=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items --status "$status" \
        2>>"$LOG_FILE"); then
      log "WARNING: query-status-items '$status' failed (transient?); on-demand device runs wait"
      continue
    fi
    count=$(echo "$items" | jq 'length' 2>/dev/null || echo "0")
    [[ "$count" =~ ^[0-9]+$ ]] || count=0
    for ((idx=0; idx<count; idx++)); do
      if node "$SCRIPT_DIR/lib/state-cli.mjs" factory:paused? --state-file "$STATE_FILE" 2>/dev/null; then
        return 0
      fi
      item=$(echo "$items" | jq -c ".[${idx}]")
      issue_num=$(echo "$item" | jq -r '.issueNumber')
      item_labels=$(echo "$item" | jq -r '.labels // [] | join(",")')
      [[ "$issue_num" =~ ^[0-9]+$ ]] || continue
      [[ ",$item_labels," == *",$(device_run_label),"* ]] || continue
      # Once per issue per tick, whichever column lists it.
      [[ "$seen" != *",$issue_num,"* ]] || continue
      seen="$seen$issue_num,"
      if CARD_OPT_OUT=$(card_opted_out "$item_labels"); then
        log "Issue #$issue_num: on-demand device run: skipping ($CARD_OPT_OUT)"; continue
      fi
      if [[ ",$item_labels," == *",support,"* ]]; then
        log "Issue #$issue_num: on-demand device run: skipping (support label — nightly-support.sh owns these)"; continue
      fi
      state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
        --state-file "$STATE_FILE" 2>/dev/null || echo "{}")
      prev=$(echo "$state_json" | jq -r '.deviceRunRequest // ""' 2>/dev/null || echo "")
      # Started earlier, but the label wouldn't come off: only that is left,
      # whatever the PR's head is now (a run already went for this label).
      # A label added again after it came off starts a new run.
      if [[ "$prev" == *:label-stuck ]]; then
        if [[ "$DRY_RUN" -eq 1 ]]; then
          log "DRY-RUN: would take $(device_run_label) off #$issue_num (its run already started)"
        else
          device_run_label_remove "$issue_num" && device_ondemand_request "$issue_num" "${prev%:label-stuck}"
        fi
        continue
      fi
      # find_prior_pr prints "null" for no PR and nothing when GitHub failed.
      pr_obj=$(find_prior_pr "$issue_num" || echo "")
      [[ -n "$pr_obj" ]] || continue   # GitHub couldn't say: next tick
      pr_num=$(echo "$pr_obj" | jq -r '.number // ""' 2>/dev/null || echo "")
      if [[ ! "$pr_num" =~ ^[0-9]+$ ]]; then
        device_run_label_refuse "$issue_num" "" "the card has no open PR" || true; continue
      fi
      if ! view=$(gh pr view "$pr_num" --repo JakubAnderwald/drafto --json state,headRefOid \
          2>>"$LOG_FILE") || [[ -z "$view" ]]; then
        continue   # GitHub couldn't say: next tick
      fi
      if [[ "$(echo "$view" | jq -r '.state // ""' 2>/dev/null)" != "OPEN" ]]; then
        device_run_label_refuse "$issue_num" "" "PR #$pr_num isn't open" || true; continue
      fi
      head_sha=$(echo "$view" | jq -r '.headRefOid // ""' 2>/dev/null || echo "")
      [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]] || continue
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would start an on-demand device run for #$issue_num at ${head_sha:0:12}"
        continue
      fi
      # A Testing card whose round runs the device lane for this head anyway:
      # one run, which holds the card and whose results come with the
      # verification report (ADR-0113).
      if [[ "$status" == "Testing" ]] && verify_lane_enabled device \
          && verify_switched_on "$item_labels" \
          && [[ "$(echo "$state_json" | jq -r '.verifySha // ""' 2>/dev/null)" == "$head_sha" ]]; then
        st=$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyDevice // ""' 2>/dev/null)" "$head_sha")
        if [[ -z "$st" ]] || ! verify_state_terminal "$st"; then
          log "Issue #$issue_num: on-demand device run: the verification round runs the device lane for ${head_sha:0:12}; its results come with the verification report"
          device_ondemand_request "$issue_num" "$head_sha:round"
          device_run_label_remove "$issue_num" || true
          continue
        fi
      fi
      ledger="$(verify_device_ledger)"
      # A run that is stopping ends without results: it doesn't answer the label.
      inflight=$(jq -r --arg i "$issue_num" \
        '.inFlight // {} | select((.issue|tostring) == $i and (.stopping == null)) | .sha // ""' \
        "$ledger" 2>/dev/null || echo "")
      if [[ "$inflight" == "$head_sha" ]]; then
        log "Issue #$issue_num: on-demand device run: one is already going for ${head_sha:0:12}; its results follow"
        device_run_label_remove "$issue_num" || true
        continue
      fi
      scenario_args=()
      scenario_file=$(verify_device_scenario_file "$issue_num" "$head_sha")
      [[ -z "$scenario_file" ]] || scenario_args=(--scenario-file "$scenario_file")
      if ! out=$(node "$SCRIPT_DIR/lib/device-lane.mjs" start --issue "$issue_num" --pr "$pr_num" \
          --sha "$head_sha" --trigger on-demand --force-attempt --repo-root "$REPO_ROOT" \
          ${scenario_args[@]+"${scenario_args[@]}"} 2>>"$LOG_FILE"); then
        [[ -z "$scenario_file" ]] || rm -f "$scenario_file"
        device_ondemand_wait "$issue_num" "$head_sha" "start-error" "$prev"
        continue
      fi
      [[ -z "$scenario_file" ]] || rm -f "$scenario_file"
      out=$(printf '%s\n' "$out" | tail -1)
      started=$(echo "$out" | jq -r '.started // false' 2>/dev/null || echo "false")
      if [[ "$started" == "true" ]]; then
        run_id=$(echo "$out" | jq -r '.runId // ""' 2>/dev/null || echo "")
        if device_run_label_remove "$issue_num"; then
          device_ondemand_request "$issue_num" "$head_sha:$run_id"
        else
          device_ondemand_request "$issue_num" "$head_sha:$run_id:label-stuck"
        fi
        # Its follow-up upload runs with --no-compile: build the OCR helper now.
        evidence_ocr_provision || true
        log "Issue #$issue_num: on-demand device run started for ${head_sha:0:12}: $out"
        continue
      fi
      reason=$(echo "$out" | jq -r '.reason // ""' 2>/dev/null || echo "")
      case "$reason" in
        # Waits, and transient git / GitHub / spawn failures: next tick.
        deferred:*|stopped|fetch-failed|pr-unreadable|start-failed|abandoned|error|"")
          device_ondemand_wait "$issue_num" "$head_sha" "${reason:-no-answer}" "$prev" ;;
        head-moved) ;;   # the PR moved between the two reads: next tick
        account) device_run_label_refuse "$issue_num" "$head_sha" "the factory has no device-lane account (FACTORY_DEVICE_ACCOUNT_FILE)" || true ;;
        *-missing) device_run_label_refuse "$issue_num" "$head_sha" "a tool the lane needs is missing on the Mac mini (${reason})" || true ;;
        not-applicable) device_run_label_refuse "$issue_num" "$head_sha" "the PR changes nothing the mobile app is built from" || true ;;
        *) device_run_label_refuse "$issue_num" "$head_sha" "device-lane.mjs answered ${reason}" || true ;;
      esac
    done
  done
  return 0
}

# device_pr_head_is <pr> <sha> — is <sha> still the head of open PR <pr>?
# Returns 0 yes, 1 no (moved, merged or closed), 2 when GitHub couldn't say.
device_pr_head_is() {
  local view
  if ! view=$(gh pr view "$1" --repo JakubAnderwald/drafto --json state,headRefOid 2>>"$LOG_FILE") \
      || [[ -z "$view" ]]; then
    return 2
  fi
  [[ "$(echo "$view" | jq -r '.state // ""' 2>/dev/null)" == "OPEN" \
    && "$(echo "$view" | jq -r '.headRefOid // ""' 2>/dev/null)" == "$2" ]] || return 1
  return 0
}

# verify_device_account_file <run-dir> — the device account file whose
# password every scan of <run-dir>'s results looks for: the one the run itself
# used (meta.json paths.accountFile, as device-lane.mjs renderSecrets reads
# it), so changing FACTORY_DEVICE_ACCOUNT_FILE after a run started never takes
# that run's password out of the scan. FACTORY_DEVICE_ACCOUNT_FILE only when
# the run recorded none. Stdout is the path, or nothing.
verify_device_account_file() {
  local file=""
  if [[ -n "${1:-}" && -f "$1/meta.json" ]]; then
    file=$(jq -r '.paths.accountFile // "" | strings' "$1/meta.json" 2>/dev/null || echo "")
  fi
  [[ -n "$file" ]] || file="${FACTORY_DEVICE_ACCOUNT_FILE:-}"
  printf '%s\n' "$file"
}

# device_post_followup <issue> <run-dir> — the device lane's follow-up comment
# for one finished run (ADR-0106 decision 6), posted once, from the factory's
# own identity, like the verification report. In order: the run's commit must
# still be its open PR's head (else it is recorded as stale and nothing is
# posted, ever); the comment is composed (verify-report.mjs --kind device
# --run-ended 1: the run is over, so a platform whose scenario session never
# recorded its end reads as cut off rather than still running; scanned for the
# device account's password); unless that withheld it, the
# run's supervisor-captured screenshots are published (evidence-upload.mjs
# --source device: device images are only ever uploaded here) and the comment
# composed again with them; an OWNER comment with the run's marker means it
# is already there; the head is checked once more, last, just before posting.
# The password scanned for is the one of the account file the run itself used
# (verify_device_account_file). Records
# deviceReportPosted="<sha>:<run-id>" (":stale" or ":render-failed" when it
# settled without posting). Never moves the card. Returns 0 when settled, 1 to
# try again next tick, 2 when the run left no readable device-output.json.
device_post_followup() {
  local issue_num="$1" run_dir="$2" output sha pr_num run_id acct="" body dry withheld out rc
  local render_json marker comments
  output="$run_dir/device-output.json"
  sha=$(jq -r '.sha // ""' "$output" 2>/dev/null || echo "")
  pr_num=$(jq -r '.pr // "" | tostring' "$output" 2>/dev/null || echo "")
  run_id=$(jq -r '.runId // ""' "$output" 2>/dev/null || echo "")
  if ! [[ "$sha" =~ ^[0-9a-f]{40}$ && "$pr_num" =~ ^[1-9][0-9]*$ && "$run_id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
    log "WARNING: issue #$issue_num: device run $run_dir left no usable device-output.json; no follow-up"
    return 2
  fi
  rc=0
  device_pr_head_is "$pr_num" "$sha" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    log "WARNING: issue #$issue_num: couldn't read PR #$pr_num to post the device lane's results; trying again next tick"
    return 1
  elif [[ "$rc" -ne 0 ]]; then
    log "Issue #$issue_num: device run $run_id is for ${sha:0:12}, no longer PR #$pr_num's open head; its results aren't posted (stale)"
    verify_device_posted "$issue_num" "$sha:$run_id:stale" || true
    return 0
  fi
  acct=$(verify_device_account_file "$run_dir")
  body="$run_dir/followup.md"
  local -a render_args=(render --kind device --issue "$issue_num" --pr "$pr_num" --sha "$sha"
    --device-out "$output" --device-account-file "$acct" --run-ended 1)
  if ! dry=$(node "$SCRIPT_DIR/lib/verify-report.mjs" "${render_args[@]}" --out "$body" 2>>"$LOG_FILE") \
      || [[ ! -s "$body" ]]; then
    log "WARNING: issue #$issue_num: composing the device lane's follow-up for $run_id failed; it isn't posted"
    verify_device_posted "$issue_num" "$sha:$run_id:render-failed" || true
    return 0
  fi
  dry=$(printf '%s\n' "$dry" | tail -1)
  # Anything but a clean "false" (jq failed, odd JSON) keeps the screenshots local.
  withheld=$(echo "$dry" | jq -r '(.withheld.device == true) or any(.secretHits[]?; startswith("body:"))' \
    2>/dev/null || echo unknown)
  if [[ "$withheld" != "false" ]]; then
    log "Issue #$issue_num: the device lane's follow-up withheld its text (or its body), so its screenshots stay on the Mac mini"
  elif [[ -d "$run_dir/evidence" ]]; then
    render_json="$run_dir/followup-render.json"
    if printf '%s\n' "$dry" >"$render_json" 2>>"$LOG_FILE" \
        && evidence_upload "$issue_num" "$sha" "device-$run_id" "$run_dir/evidence" "" "$render_json" \
          "$acct" "$run_dir/upload.json" "" "" --no-compile device; then
      rm -f "$body.images"
      if out=$(node "$SCRIPT_DIR/lib/verify-report.mjs" "${render_args[@]}" \
          --device-images "$run_dir/upload.json" --out "$body.images" 2>>"$LOG_FILE") \
          && [[ -s "$body.images" ]] && mv "$body.images" "$body" 2>>"$LOG_FILE"; then
        log "Issue #$issue_num: device lane follow-up for $run_id composed with its screenshots: $(printf '%s\n' "$out" | tail -1)"
      else
        rm -f "$body.images"
        log "WARNING: composing #$issue_num's device lane follow-up with its screenshots failed; it goes out without them"
      fi
    fi
  fi
  marker="drafto-factory-device-sha:$sha:$run_id"
  if ! comments=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") || [[ -z "$comments" ]]; then
    log "WARNING: couldn't read #$issue_num's comments to post the device lane's follow-up once; trying again next tick"
    return 1
  fi
  if echo "$comments" | jq -e --arg m "$marker" \
      'any(.[]; .authorAssociation == "OWNER" and ((.body // "") | contains($m)))' >/dev/null 2>&1; then
    log "Issue #$issue_num: device lane follow-up for $run_id is already on the issue"
    verify_device_posted "$issue_num" "$sha:$run_id" || true
    return 0
  fi
  # The upload and the comment lookup take a while: the head is checked again
  # last, just before posting.
  rc=0
  device_pr_head_is "$pr_num" "$sha" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    return 1
  elif [[ "$rc" -ne 0 ]]; then
    log "Issue #$issue_num: PR #$pr_num's head moved off ${sha:0:12} while device run $run_id's follow-up was composed; it isn't posted (stale)"
    verify_device_posted "$issue_num" "$sha:$run_id:stale" || true
    return 0
  fi
  if gh issue comment "$issue_num" --repo JakubAnderwald/drafto --body-file "$body" >>"$LOG_FILE" 2>&1; then
    log "Issue #$issue_num: device lane follow-up for ${sha:0:12} ($run_id) posted: $dry"
  else
    log "WARNING: posting the device lane's follow-up on #$issue_num failed; trying again next tick (body in $body)"
    return 1
  fi
  verify_device_posted "$issue_num" "$sha:$run_id" || true
  return 0
}

# verify_hand_back <item-id> <issue> <pr> <head-sha> <reason> <state-json>
#   [<open-threads>]
# Testing → In Review, for a reason about the commit rather than the evidence:
# head-moved, ci-red, not-reviewed or threads. In Review's fix loop is the only
# place those get fixed. Thread hand-backs are counted per commit
# (verifyBounces), the budget verify-decide.mjs stops bouncing on threads at;
# the others aren't, because each is already bounded (a new commit, the fix
# loop's attempts, a review that runs once per commit). Attempts are NOT reset,
# so an oscillation still burns the fix budget toward Blocked (#463). One short
# comment per commit and reason; a failed move leaves everything for the next
# tick.
verify_hand_back() {
  local item_id="$1" issue_num="$2" pr_num="$3" head_sha="$4" reason="$5" state_json="$6"
  local threads="${7:-}" bounces why marker
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would hand #$issue_num back to In Review ($reason) and stop its verification lanes"
    return 0
  fi
  verify_stop_lanes "$issue_num" "$head_sha" "$reason" || true
  if ! transition_status "$item_id" "$issue_num" "In Review"; then
    log "WARNING: couldn't hand #$issue_num back to In Review ($reason); it stays in Testing for the next tick"
    return 1
  fi
  if [[ "$reason" == "threads" ]]; then
    bounces=$(verify_sha_count "$(echo "$state_json" | jq -r '.verifyBounces // ""' 2>/dev/null || echo "")" "$head_sha")
    bounces=$((bounces + 1))
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyBounces "$head_sha:$bounces" \
      --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    log "Issue #$issue_num: Testing → In Review (threads; thread hand-back $bounces/$FACTORY_VERIFY_BOUNCE_MAX for ${head_sha:0:12})"
  else
    log "Issue #$issue_num: Testing → In Review ($reason, ${head_sha:0:12})"
  fi
  # A red hand-back promises the fix loop: forget an earlier no-op record.
  [[ "$reason" == "ci-red" ]] && clear_ci_noop "$issue_num"
  case "$reason" in
    head-moved) why="PR #$pr_num's head moved to \`${head_sha:0:12}\` while the previous commit was being verified." ;;
    ci-red) why="A required check is red on PR #$pr_num at \`${head_sha:0:12}\`." ;;
    not-reviewed) why="\`${head_sha:0:12}\` hasn't been through the factory's code review yet." ;;
    threads) why="PR #$pr_num has ${threads:-some} unresolved review thread(s) on \`${head_sha:0:12}\`." ;;
    *) why="PR #$pr_num at \`${head_sha:0:12}\` isn't ready to verify ($reason)." ;;
  esac
  marker="drafto-factory-verify-handback:${head_sha:0:12}:$reason"
  if ! issue_has_marker "$issue_num" "$marker"; then
    gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
      --body "🏭 **Back to In Review before verification.**

$why In Review's fix loop takes it from here; the card comes back to **Testing** \
by itself once CI is green, the commit is reviewed and every thread is answered. \
This is about the commit, not a test result: verification never holds a card back.

<!-- $marker -->" >>"$LOG_FILE" 2>&1 || true
  fi
  return 0
}

# verify_pr_platforms <pr> — set VERIFY_DIFF_FILES, VERIFY_PLATFORMS (the
# platforms derived from the PR diff, as the In Review path derives them; the
# betas use them) and VERIFY_LANE_PLATFORMS (their verification variant,
# verify_platforms_of; the lanes and the report use it). Returns 1, with both
# '{}', when the diff can't be read.
verify_pr_platforms() {
  VERIFY_DIFF_FILES=""
  VERIFY_PLATFORMS='{}'
  VERIFY_LANE_PLATFORMS='{}'
  if ! VERIFY_DIFF_FILES=$(gh pr diff "$1" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
    VERIFY_DIFF_FILES=""
    return 1
  fi
  VERIFY_PLATFORMS=$(printf '%s\n' "$VERIFY_DIFF_FILES" \
    | node "$SCRIPT_DIR/lib/dispatch-release.mjs" derive-platforms --diff-file - 2>>"$LOG_FILE" || echo '{}')
  [[ -n "$VERIFY_PLATFORMS" ]] || VERIFY_PLATFORMS='{}'
  VERIFY_LANE_PLATFORMS=$(verify_platforms_of "$VERIFY_DIFF_FILES")
  return 0
}

# verify_platforms_of <diff-files> — the verification variant of the PR's
# platforms (derive-platforms --verify, ADR-0053's 5C): mobile and desktop as
# the plain derivation has them, web also true when packages/shared/ changed
# (the web app imports it), and webViaShared when that is the only way web
# came in. Only the verification stage reads it: the betas, the In Test
# platforms, the parity check and the preview gate keep the plain derivation.
# '{}' when it can't be derived. Stdout is the value.
verify_platforms_of() {
  local out
  out=$(printf '%s\n' "$1" \
    | node "$SCRIPT_DIR/lib/dispatch-release.mjs" derive-platforms --verify --diff-file - 2>>"$LOG_FILE") \
    || out=""
  [[ -n "$out" ]] || out='{}'
  printf '%s\n' "$out"
}

# scenario_platforms <issue> <head-sha> <diff-files> <platforms> — the
# platforms a test scenario for <head-sha> is written with: <platforms> (the
# plain ones), unless <head-sha> has a verification round (verifySha). The
# Testing column's scenario is then written with the verification variant
# (verify_platforms_of), so a packages/shared/-only PR gets the ### Web section
# its browser lane walks, and any later rewrite for that same commit keeps it:
# the In Review promotion re-posts the scenario for a card handed back without
# a new commit (a thread, a red check, a drag back). Falls back to <platforms>
# when the state or the variant can't be read. Stdout is the value. Named
# outside verify_* because every scenario writer calls it, the In Test
# promotion and the In Test sweep included, not only the Testing stage.
scenario_platforms() {
  local issue_num="$1" head_sha="$2" diff_files="$3" platforms="$4" round out
  if [[ -n "$head_sha" ]]; then
    round=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.verifySha // ""' 2>/dev/null || echo "")
    if [[ "$round" == "$head_sha" ]]; then
      out=$(verify_platforms_of "$diff_files")
      if [[ "$out" != "{}" ]]; then
        printf '%s\n' "$out"
        return 0
      fi
    fi
  fi
  printf '%s\n' "$platforms"
}

# verify_scenario_file <comments-json> <head-sha> <out> — write the factory's
# scenario comment for exactly <head-sha> to <out>: the one the browser runner
# runs, chosen by factory-bundle.mjs's selectScenarioComment (OWNER, the exact
# full-SHA marker, not the fallback). Returns 1, with no file, when there is
# none. Arguments travel in the environment: an extra argv word would make the
# imported module think it is the entry point and run its own CLI.
verify_scenario_file() {
  local comments_json="$1" head_sha="$2" out="$3"
  if printf '%s' "$comments_json" \
      | VERIFY_BUNDLE_LIB="$SCRIPT_DIR/lib/factory-bundle.mjs" VERIFY_HEAD_SHA="$head_sha" node -e '
          let buf = "";
          process.stdin.on("data", (d) => { buf += d; });
          process.stdin.on("end", async () => {
            const { selectScenarioComment } = await import(process.env.VERIFY_BUNDLE_LIB);
            const c = selectScenarioComment(JSON.parse(buf || "[]"), process.env.VERIFY_HEAD_SHA);
            if (c) process.stdout.write(c.body);
          });' >"$out" 2>>"$LOG_FILE" && [[ -s "$out" ]]; then
    return 0
  fi
  rm -f "$out"
  return 1
}

# verify_compose_report <issue> <pr> <head-sha> <platforms> <lanes-json>
#   <cr-note> <comments-json> <state-json> <gaps-json> <body-file>
# Compose the verification report into <body-file> with verify-report.mjs. The
# secret files are the ones the lanes could have held: the browser runner's
# test account and sign-in key, and the bypass secret. Each is passed when its
# file exists, so an existing but unreadable one withholds the lane text
# (failing closed); a file that isn't there is passed as "", because the lanes
# read their secrets from these same paths and so never had it. The one
# exception is the bypass secret of a shell run that was given it: its path is
# passed even if the file has gone since, so the composer fails closed instead
# of skipping a literal the lane did hold. The shell run's own facts also add
# their coverage gaps (no bypass secret, no preview, no session). When the
# device lane (ADR-0106) has a run for this commit, its device-output.json goes
# in with the device account file. The promotion waited for the run or stopped
# it (ADR-0113), so the report carries its final results, and, for a run that
# finished and whose text wasn't withheld, its screenshots
# (verify_device_report_images), so no follow-up comment is posted for it.
# Returns 1 when the composer fails.
verify_compose_report() {
  local issue_num="$1" pr_num="$2" head_sha="$3" platforms="$4" lanes="$5" cr_note="$6"
  local comments_json="$7" state_json="$8" gaps="$9" body_file="${10}"
  local scenario_file beta_lanes="" bypass="" account="" signin_key="" shell_dir="" browser_dir="" out
  local lane_facts merged beta_reused="[]" device_dir="" device_state device_done=0
  local render_state device_run dev_out
  mkdir -p "$VERIFY_DIR" 2>>"$LOG_FILE" || return 1
  scenario_file="$VERIFY_DIR/report-$issue_num-$head_sha.scenario.md"
  verify_scenario_file "$comments_json" "$head_sha" "$scenario_file" || scenario_file=""
  # The beta lanes dispatched for this commit, as intest_dispatch_betas recorded
  # them: read, never re-dispatched, so composing a report can't start a build.
  # Lanes reused from an earlier commit's build (ADR-0081) come with its numbers.
  if [[ "$(echo "$state_json" | jq -r '.intestBetaSha // ""' 2>/dev/null)" == "$head_sha" ]]; then
    beta_lanes=$(echo "$state_json" | jq -r '.intestBetaLanes // ""' 2>/dev/null || echo "")
    # Only entries still valid now: this may run on a tick where the dispatch
    # didn't (beta dispatch off, or a Testing card), so the record can be stale.
    beta_reused=$(intest_reused_builds \
      "{\"reused\":$(intest_reused_json "$(intest_reused_valid \
        "$(echo "$state_json" | jq -r '.intestBetaReused // ""' 2>/dev/null)" "$state_json")")}" \
      "$comments_json" | jq -c '.reused // []' 2>/dev/null || echo "[]")
  fi
  [[ -e "$FACTORY_VERIFY_BYPASS_FILE" ]] && bypass="$FACTORY_VERIFY_BYPASS_FILE"
  [[ -e "$FACTORY_BROWSER_ACCOUNT_FILE" ]] && account="$FACTORY_BROWSER_ACCOUNT_FILE"
  [[ -e "$FACTORY_BROWSER_SIGNIN_KEY_FILE" ]] && signin_key="$FACTORY_BROWSER_SIGNIN_KEY_FILE"
  # A lane's run dir only belongs in this report when its result is for this commit.
  if [[ -n "$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyShell // ""' 2>/dev/null)" "$head_sha")" ]]; then
    shell_dir=$(echo "$state_json" | jq -r '.verifyShellRunDir // ""' 2>/dev/null || echo "")
  fi
  if [[ -n "$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyBrowser // ""' 2>/dev/null)" "$head_sha")" ]]; then
    browser_dir=$(echo "$state_json" | jq -r '.verifyBrowserRunDir // ""' 2>/dev/null || echo "")
  fi
  if [[ -n "$(verify_sha_value "$(echo "$state_json" | jq -r '.verifyDevice // ""' 2>/dev/null)" "$head_sha")" ]]; then
    device_dir=$(echo "$state_json" | jq -r '.verifyDeviceRunDir // ""' 2>/dev/null || echo "")
  fi
  if [[ -n "$shell_dir" && -d "$shell_dir" ]] \
      && lane_facts=$(node "$SCRIPT_DIR/lib/verify-lane.mjs" gaps --run-dir "$shell_dir" 2>>"$LOG_FILE"); then
    lane_facts=$(printf '%s\n' "$lane_facts" | tail -1)
    if [[ "$(echo "$lane_facts" | jq -r '.bypassUsed // false' 2>/dev/null)" == "true" ]]; then
      bypass="$FACTORY_VERIFY_BYPASS_FILE"
    fi
    if merged=$(jq -nc --argjson a "$gaps" --argjson b "$lane_facts" '$a + ($b.gaps // [])' 2>/dev/null) \
        && [[ -n "$merged" ]]; then
      gaps="$merged"
    fi
  fi
  local -a render_args=(render --issue "$issue_num" --pr "$pr_num"
    --sha "$head_sha" --scenario-file "$scenario_file" --platforms "$platforms"
    --beta-lanes "$beta_lanes" --beta-reused "$beta_reused"
    --shell-state "$(echo "$lanes" | jq -r '.shell // "none"' 2>/dev/null || echo none)"
    --shell-dir "$shell_dir"
    --browser-state "$(echo "$lanes" | jq -r '.browser // "none"' 2>/dev/null || echo none)"
    --browser-dir "$browser_dir" --gaps "$gaps" --cr-note "$cr_note"
    --account-file "$account" --bypass-file "$bypass"
    --signin-key-file "$signin_key")
  # The device lane: its run's output only for a state that run produced,
  # still running or finished (verify_device_state_from_run). A run the
  # promotion stops (feedback, verification off), one stopped or retried
  # before it (retry:*, read here as skipped:after-*), and a refusal recorded
  # beside an earlier run's kept dir (unavailable:no-account, …) have no
  # results to promise. Its state goes in either way (--device-state), so with
  # no output for this commit the device rows say why. The device account file
  # is the one the run used (verify_device_account_file): every run had one
  # (the lane refuses to start without it), so a file gone since fails closed.
  # A run whose follow-up comment already went out (its hold ran out while the
  # card was still in Testing) isn't shown again: the rows point at that
  # comment (skipped:in-followup).
  device_state=$(echo "$lanes" | jq -r '.device // ""' 2>/dev/null || echo "")
  render_state="$device_state"
  case "${device_state%%:*}" in
    running|reported|timeout|unavailable)
      if [[ -n "$device_dir" && -f "$device_dir/device-output.json" ]] \
          && verify_device_state_from_run "$issue_num" "$head_sha" "$device_state" "$device_dir"; then
        device_run=$(jq -r '.runId // "" | strings' "$device_dir/device-output.json" 2>/dev/null || echo "")
        if [[ -n "$device_run" ]] \
            && [[ "$(echo "$state_json" | jq -r '.deviceReportPosted // ""' 2>/dev/null)" == "$head_sha:$device_run" ]]; then
          render_state="skipped:in-followup"
        else
          render_args+=(--device-out "$device_dir/device-output.json"
            --device-account-file "$(verify_device_account_file "$device_dir")")
          # A finished run whose results this report shows: once the report is
          # posted, its follow-up isn't needed (verify_device_report_posted).
          # The renderer agrees: with finishedAt set it reads the run as over,
          # so no platform there says results follow (a supervisor that ended
          # normally left every platform's state terminal, its scenario
          # session's included). A run that died has no finishedAt, so its
          # follow-up is posted.
          if jq -e '.finishedAt != null and ([.platforms[]?.state] | all(. != "running"))' \
              "$device_dir/device-output.json" >/dev/null 2>&1; then
            device_done=1
          fi
        fi
      fi
      ;;
  esac
  case "$render_state" in
    ""|none|skipped:lane-off|skipped:not-built) ;;
    *) render_args+=(--device-state "$render_state") ;;
  esac
  # A new composition replaces any earlier one: its marker must not outlive
  # that body, or a minimal notice posted after a failed render would mark the
  # results as reported (verify_device_report_posted). A retry of a saved body
  # (verify_report_retry) doesn't compose, so it keeps the marker.
  [[ -z "$device_dir" ]] || rm -f "$device_dir/report-composed.pending"
  # Composed without screenshots first: that render's scan decides whether the
  # Web lane's may be published at all (verify_publish_screenshots).
  if ! out=$(node "$SCRIPT_DIR/lib/verify-report.mjs" "${render_args[@]}" --out "$body_file" 2>>"$LOG_FILE"); then
    return 1
  fi
  [[ -s "$body_file" ]] || return 1
  # Only when the report shows them: the device lane's text not withheld.
  if [[ -n "$device_dir" ]]; then
    if [[ "$device_done" -eq 1 ]] \
        && [[ "$(printf '%s\n' "$out" | tail -1 | jq -r '.withheld.device == false' 2>/dev/null)" == "true" ]]; then
      printf '%s\n' "$head_sha" >"$device_dir/report-composed.pending" 2>>"$LOG_FILE" || true
      # The round's run is over, so the report carries its screenshots too
      # (ADR-0113), and no follow-up comment is posted for it. Composed again
      # with them before the Web lane's, which re-renders with these args.
      if verify_device_report_images "$issue_num" "$head_sha" "$device_dir" "$out"; then
        rm -f "$body_file.images"
        if dev_out=$(node "$SCRIPT_DIR/lib/verify-report.mjs" "${render_args[@]}" \
            --device-images "$device_dir/upload.json" --out "$body_file.images" 2>>"$LOG_FILE") \
            && [[ -s "$body_file.images" ]] && mv "$body_file.images" "$body_file" 2>>"$LOG_FILE"; then
          render_args+=(--device-images "$device_dir/upload.json")
          log "Issue #$issue_num: verification report for ${head_sha:0:12} composed with the device lane's screenshots: $(printf '%s\n' "$dev_out" | tail -1)"
        else
          rm -f "$body_file.images"
          log "WARNING: composing #$issue_num's verification report with the device lane's screenshots failed; it goes out without them, and they stay on the Mac mini"
        fi
      fi
    fi
  fi
  log "Issue #$issue_num: verification report for ${head_sha:0:12} composed: $(printf '%s\n' "$out" | tail -1)"
  verify_publish_screenshots "$issue_num" "$head_sha" "$lanes" "$browser_dir" \
    "$bypass" "$signin_key" "$out" "$body_file" "${render_args[@]}"
  return 0
}

# verify_device_report_images <issue> <head-sha> <device-dir> <render-json-line>
# The round's device screenshots for the verification report (ADR-0113), under
# the follow-up comment's rules (ADR-0106 decision 8, ADR-0096): only when the
# render withheld neither the device lane's text nor the body, published by
# evidence_upload, which scans them for the run's device account and never
# compiles the OCR helper in --watch (--no-compile). Returns 0 when
# <device-dir>/upload.json is ready for --device-images, 1 otherwise (the
# report goes out without them, and they stay on the Mac mini). Never fails
# the tick.
verify_device_report_images() {
  local issue_num="$1" head_sha="$2" device_dir="$3" dry="$4" withheld run_id render_json
  [[ -n "$device_dir" && -d "$device_dir/evidence" ]] || return 1
  dry=$(printf '%s\n' "$dry" | tail -1)
  # Anything but a clean "false" (jq failed, odd JSON) keeps them local.
  withheld=$(echo "$dry" | jq -r '(.withheld.device == true) or any(.secretHits[]?; startswith("body:"))' \
    2>/dev/null || echo unknown)
  if [[ "$withheld" != "false" ]]; then
    log "Issue #$issue_num: the verification report withheld the device lane's text (or its body), so its screenshots stay on the Mac mini"
    return 1
  fi
  run_id=$(jq -r '.runId // "" | strings' "$device_dir/device-output.json" 2>/dev/null || echo "")
  [[ "$run_id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || return 1
  render_json="$device_dir/report-render.json"
  printf '%s\n' "$dry" >"$render_json" 2>>"$LOG_FILE" || return 1
  if ! evidence_upload "$issue_num" "$head_sha" "device-$run_id" "$device_dir/evidence" "" "$render_json" \
      "$(verify_device_account_file "$device_dir")" "$device_dir/upload.json" "" "" --no-compile device; then
    log "WARNING: issue #$issue_num: publishing the device lane's screenshots failed; the verification report goes out without them, and they stay on the Mac mini"
    return 1
  fi
  return 0
}

# verify_publish_screenshots <issue> <head-sha> <lanes-json> <browser-dir>
#   <bypass-file|""> <signin-key-file|""> <render-json-line> <body-file> <render-args…>
# The Web lane's screenshots in the verification report (ADR-0096). The report
# has just been composed without them; only when the browser lane reported and
# that render withheld neither its text nor the body are the browser run's
# screenshots published (evidence_upload), and the report composed again with
# them inside the lane's details. The image markup comes from the upload record
# alone, so it can't change what the secret scan sees. The images are scanned
# for the test account's password (its file must be readable: the browser run
# had it, so a missing one fails closed) and the composer's other secret files.
# It runs in --watch, so the OCR helper is never compiled here (--no-compile):
# the browser run built it. Any failure keeps the first render. Never fails.
verify_publish_screenshots() {
  local issue_num="$1" head_sha="$2" lanes="$3" browser_dir="$4" bypass="$5" signin_key="$6"
  local dry="$7" body_file="$8"
  shift 8
  local st withheld guard_log="" render_json out
  st=$(echo "$lanes" | jq -r '.browser // "none"' 2>/dev/null || echo none)
  [[ "$st" == reported* && -n "$browser_dir" && -d "$browser_dir/evidence" ]] || return 0
  dry=$(printf '%s\n' "$dry" | tail -1)
  # Anything but a clean "false" (jq failed, odd JSON) keeps them local.
  withheld=$(echo "$dry" | jq -r '(.withheld.browser == true) or any(.secretHits[]?; startswith("body:"))' \
    2>/dev/null || echo unknown)
  if [[ "$withheld" != "false" ]]; then
    log "Issue #$issue_num: the verification report withheld the Web lane's text (or its body), so the lane's screenshots stay on the Mac mini"
    return 0
  fi
  render_json="$browser_dir/verify-render.json"
  printf '%s\n' "$dry" >"$render_json" 2>>"$LOG_FILE" || return 0
  guard_log=$(browser_guard_log "$browser_dir") || guard_log=""
  evidence_upload "$issue_num" "$head_sha" "verify-${browser_dir##*-}" "$browser_dir/evidence" "$guard_log" \
    "$render_json" "$FACTORY_BROWSER_ACCOUNT_FILE" "$browser_dir/upload.json" "$bypass" "$signin_key" \
    --no-compile || return 0
  rm -f "$body_file.images"
  if out=$(node "$SCRIPT_DIR/lib/verify-report.mjs" "$@" --browser-images "$browser_dir/upload.json" \
      --out "$body_file.images" 2>>"$LOG_FILE") && [[ -s "$body_file.images" ]] \
      && mv "$body_file.images" "$body_file" 2>>"$LOG_FILE"; then
    log "Issue #$issue_num: verification report for ${head_sha:0:12} composed with the Web lane's screenshots: $(printf '%s\n' "$out" | tail -1)"
    return 0
  fi
  rm -f "$body_file.images"
  log "WARNING: composing #$issue_num's verification report with the Web lane's screenshots failed; it goes out without them"
  return 0
}

# verify_minimal_report <pr> <head-sha> <body-file> — the deterministic notice
# posted when the report can't be composed. It carries both report markers, so
# post-once and the feedback filter treat it like the real one.
verify_minimal_report() {
  local pr_num="$1" head_sha="$2" body_file="$3"
  mkdir -p "$VERIFY_DIR" 2>>"$LOG_FILE" || true
  printf '%s\n' "🏭 **Verification before In Test**

**Verdict: INCOMPLETE** for \`${head_sha:0:12}\` (PR #$pr_num): the verification \
report couldn't be composed, so there is no automated evidence for this commit.

Evidence, not a gate: the card is now In Test. Test it by hand from the test \
scenario above.

<!-- drafto-factory-verify-report -->
<!-- drafto-factory-verify-sha:$head_sha -->" >"$body_file" 2>>"$LOG_FILE"
}

# verify_post_report <issue> <head-sha> <body-file> — post the report once per
# commit. Skips (and records) when an OWNER comment already carries this
# commit's sha marker: anyone can paste a marker on a public repo, but only the
# factory's identity counts. Records verifyReportSha on success; counts a
# failure (unreadable comments included) in verifyReportPosts so the In Test
# sweep's retries stop at VERIFY_REPORT_POST_MAX. Returns 0 once it's posted.
verify_post_report() {
  local issue_num="$1" head_sha="$2" body_file="$3" comments rec n
  if comments=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE") && [[ -n "$comments" ]]; then
    if echo "$comments" | jq -e --arg m "drafto-factory-verify-sha:$head_sha" \
        'any(.[]; .authorAssociation == "OWNER" and ((.body // "") | contains($m)))' >/dev/null 2>&1; then
      log "Issue #$issue_num: verification report for ${head_sha:0:12} is already on the issue"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyReportSha "$head_sha" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      verify_device_report_posted "$issue_num" "$head_sha"
      return 0
    fi
    if [[ -s "$body_file" ]] && gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
        --body-file "$body_file" >>"$LOG_FILE" 2>&1; then
      log "Issue #$issue_num: verification report for ${head_sha:0:12} posted"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyReportSha "$head_sha" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      verify_device_report_posted "$issue_num" "$head_sha"
      return 0
    fi
    log "WARNING: posting the verification report on #$issue_num failed; it stays in $body_file"
  else
    log "WARNING: couldn't read #$issue_num's comments to post its verification report once; trying again later"
  fi
  rec=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" --state-file "$STATE_FILE" \
    2>>"$LOG_FILE" | jq -r '.verifyReportPosts // ""' 2>/dev/null || echo "")
  n=$(verify_sha_count "$rec" "$head_sha")
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" verifyReportPosts \
    "$head_sha:$((n + 1))" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  return 1
}

# verify_promote <item-id> <issue> <pr> <head-sha> <reason> <lanes-json>
#   <state-json> <comments-json>
# Testing → In Test with the report. Compose first (a composer failure becomes
# the minimal notice), then move the card (advance first, ADR-0030: the report
# says "the card is now In Test", so it is only posted once that's true), then
# post once and apply today's promotion resets. A failed move leaves the card in
# Testing, nothing posted, for the next tick. Runs with verification off too:
# the report then lists every lane as skipped, which still gives the human the
# manual steps.
verify_promote() {
  local item_id="$1" issue_num="$2" pr_num="$3" head_sha="$4" reason="$5" lanes="$6"
  local state_json="$7" comments_json="$8" cr_note gaps='[]' body_file minimal=0 report_plats
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would promote #$issue_num Testing → In Test ($reason) and post the verification report for ${head_sha:0:12}"
    return 0
  fi
  # A lane still running at a cap (the hold cap, or the device lane's ceiling),
  # or cut short by feedback, has nothing left to contribute: stop it before
  # composing, so its slot (and Chrome) is free and the report shows it as cut
  # off rather than racing its output. No run carries on into In Test (ADR-0113).
  verify_stop_lanes "$issue_num" "$head_sha" "$reason" || true
  if ! verify_pr_platforms "$pr_num"; then
    log "WARNING: couldn't read PR #$pr_num's changed files; the report's platform rows may be wrong"
    gaps='[{"lane":"","reason":"the PR'"'"'s changed files couldn'"'"'t be read, so the platform rows may be wrong"}]'
  fi
  # The report shows the verification platforms (ADR-0053, 5C). When only that
  # variant couldn't be derived, the plain platforms still give the native
  # rows, and a gap says the Web row may be wrong.
  report_plats="$VERIFY_LANE_PLATFORMS"
  if [[ "$report_plats" == "{}" && "$VERIFY_PLATFORMS" != "{}" ]]; then
    report_plats="$VERIFY_PLATFORMS"
    gaps=$(jq -nc --argjson a "$gaps" \
      --arg r "the verification platforms couldn't be derived from the changed files, so the Web row may miss a packages/shared/ change" \
      '$a + [{lane: "browser", reason: $r}]' 2>/dev/null || echo "$gaps")
  fi
  cr_note=$(verify_cr_note "$issue_num" "$head_sha" "$state_json")
  body_file="$VERIFY_DIR/report-$issue_num-$head_sha.md"
  if ! verify_compose_report "$issue_num" "$pr_num" "$head_sha" "$report_plats" "$lanes" "$cr_note" \
      "$comments_json" "$state_json" "$gaps" "$body_file"; then
    log "WARNING: composing the verification report for #$issue_num failed; posting the minimal notice instead"
    verify_minimal_report "$pr_num" "$head_sha" "$body_file"
    minimal=1
  fi
  if ! transition_status "$item_id" "$issue_num" "In Test"; then
    log "WARNING: couldn't move #$issue_num from Testing to In Test ($reason); it stays in Testing for the next tick"
    return 1
  fi
  log "Issue #$issue_num: Testing → In Test ($reason)"
  # The minimal notice carries no browser result: the In Test run reports.
  [[ "$minimal" -eq 0 ]] || verify_browser_unclaim "$issue_num" "$head_sha" "$state_json"
  verify_post_report "$issue_num" "$head_sha" "$body_file" || true
  # Today's promotion resets (see the In Review → In Test block): a fresh fix
  # budget, CodeRabbit run cap and branch-update budget for the next revision round.
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastWatchAt \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$issue_num" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" crCliRuns "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" branchUpdates "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  return 0
}

# verify_report_retry <issue> <head-sha> <state-json> — from the In Test sweep:
# post a report that its promotion composed but couldn't post. Only a report
# the promotion actually wrote to disk is retried (so a card that reached In
# Test without verification never gets one), at most VERIFY_REPORT_POST_MAX
# failed attempts per commit, the n-th retry no sooner than
# n × VERIFY_REPORT_RETRY_STEP_MIN after the report was composed (the body
# file's mtime): retrying in the promoting tick itself, or on each of the next
# two, would spend the budget inside one short outage. Silent when there is
# nothing to do.
verify_report_retry() {
  local issue_num="$1" head_sha="$2" state_json="$3" body_file n
  [[ "$DRY_RUN" -eq 0 && -n "$head_sha" ]] || return 0
  body_file="$VERIFY_DIR/report-$issue_num-$head_sha.md"
  [[ -s "$body_file" ]] || return 0
  [[ "$(echo "$state_json" | jq -r '.verifyReportSha // ""' 2>/dev/null)" != "$head_sha" ]] || return 0
  n=$(verify_sha_count "$(echo "$state_json" | jq -r '.verifyReportPosts // ""' 2>/dev/null || echo "")" "$head_sha")
  [[ "$n" -lt "$VERIFY_REPORT_POST_MAX" ]] || return 0
  if [[ "$n" -gt 0 && -n "$(find "$body_file" -mmin "-$((n * VERIFY_REPORT_RETRY_STEP_MIN))" 2>/dev/null)" ]]; then
    return 0
  fi
  log "Issue #$issue_num: the verification report for ${head_sha:0:12} isn't on the issue yet; posting it (failed attempts so far: $n/$VERIFY_REPORT_POST_MAX)"
  if ! verify_post_report "$issue_num" "$head_sha" "$body_file" && [[ $((n + 1)) -ge "$VERIFY_REPORT_POST_MAX" ]]; then
    log "WARNING: giving up on posting #$issue_num's verification report for ${head_sha:0:12}; it stays in $body_file"
    verify_browser_unclaim "$issue_num" "$head_sha" "$state_json"
  fi
  return 0
}

# verify_sweep_card <item-id> <issue> <labels> — one Testing card: gather the
# facts, ask verify-decide.mjs, carry out its action. Every lookup failure
# either skips the card for this tick or degrades to what the decision module
# treats as unknown; nothing here can fail the tick.
verify_sweep_card() {
  local item_id="$1" issue_num="$2" labels="$3"
  local pr_obj pr_num pr_view pr_state head_sha state_json comments_json enabled=0
  local failing pending ci threads_json threads="null" hwm feedback=false lanes facts out
  local action reason bounces cr_note
  pr_obj=$(find_prior_pr "$issue_num" || echo "")
  if [[ -z "$pr_obj" || "$pr_obj" == "null" ]]; then
    log "Issue #$issue_num: in Testing but no factory PR found; leaving it for the operator"
    return 0
  fi
  pr_num=$(echo "$pr_obj" | jq -r '.number')
  if ! pr_view=$(gh pr view "$pr_num" --repo JakubAnderwald/drafto \
      --json state,statusCheckRollup,comments,headRefOid,labels 2>>"$LOG_FILE") || [[ -z "$pr_view" ]]; then
    log "WARNING: gh pr view #$pr_num failed (transient?); Testing card #$issue_num waits for the next tick"
    return 0
  fi
  pr_state=$(echo "$pr_view" | jq -r '.state // ""' 2>/dev/null || echo "")
  head_sha=$(echo "$pr_view" | jq -r '.headRefOid // ""' 2>/dev/null || echo "")
  if [[ "$pr_state" == "OPEN" && -z "$head_sha" ]]; then
    log "WARNING: PR #$pr_num has no head SHA in the snapshot (transient?); Testing card #$issue_num waits for the next tick"
    return 0
  fi
  # Migration approval (ADR-0078), every tick the card is in Testing, as in
  # In Review: a label the SQL changed under comes off here. Reads the head and
  # labels from pr_view (an open PR only); never changes the decision below.
  migration_approval_vouch_view "$issue_num" "$pr_num" "$pr_view" || true
  # A failed read is not an empty record: read as one, it would hand the card
  # back as "not reviewed", with a public comment saying so.
  if ! state_json=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$issue_num" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE") || [[ -z "$state_json" ]]; then
    log "WARNING: couldn't read #$issue_num's factory state; Testing card waits for the next tick"
    return 0
  fi
  comments_json=$(fetch_issue_comments "$issue_num" 2>>"$LOG_FILE" || echo "[]")
  [[ -n "$comments_json" ]] || comments_json="[]"
  # Switched on for this card is enough here: the column lookup only decides
  # whether a card may ENTER Testing, and a failed lookup must not drain cards
  # that are already mid-round.
  verify_switched_on "$labels" && enabled=1

  # The rest only matters to a card that is really being verified: with the
  # switch off (or the PR gone) the decision is drain-or-leave either way.
  ci="pending"
  if [[ "$enabled" -eq 1 && "$pr_state" == "OPEN" ]]; then
    failing=$(pr_failing_required "$pr_view")
    pending=$(pr_pending_required "$pr_view")
    [[ "$failing" =~ ^[0-9]+$ ]] || failing=0
    [[ "$pending" =~ ^[0-9]+$ ]] || pending=0
    if [[ "$failing" -gt 0 ]]; then
      ci="red"
    elif [[ "$pending" -eq 0 ]] && ci_required_green "$pr_view"; then
      ci="green"
    fi
    # Threads only once CI has settled green, as In Review's fix loop reads
    # them: a re-run with a thread open waits here rather than bouncing early.
    if [[ "$ci" == "green" ]] && threads_json=$(fetch_review_threads "$pr_num" 2>>"$LOG_FILE") \
        && [[ -n "$threads_json" ]]; then
      threads=$(echo "$threads_json" | jq 'length' 2>/dev/null || echo "null")
      [[ "$threads" =~ ^[0-9]+$ ]] || threads="null"
    fi
    hwm=$(echo "$state_json" | jq -r '.lastFeedbackAt // ""' 2>/dev/null || echo "")
    has_actionable_feedback "$comments_json" "$hwm" "$issue_num" && feedback=true
  fi
  bounces=$(verify_sha_count "$(echo "$state_json" | jq -r '.verifyBounces // ""' 2>/dev/null || echo "")" "$head_sha")
  lanes=$(verify_lane_states "$state_json" "$head_sha" "$enabled")
  # One jq pass: the record's own fields straight from state_json, the rest as
  # arguments.
  facts=$(echo "$state_json" | jq -c \
    --argjson enabled "$([[ "$enabled" -eq 1 ]] && echo true || echo false)" \
    --arg prState "$pr_state" --arg headSha "$head_sha" --arg requiredCi "$ci" \
    --argjson openThreads "$threads" --argjson bounces "$bounces" \
    --argjson bounceMax "$FACTORY_VERIFY_BOUNCE_MAX" --argjson newFeedback "$feedback" \
    --argjson lanes "$lanes" \
    --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson holdMaxMin "$FACTORY_VERIFY_HOLD_MAX_MIN" \
    --argjson deviceHoldMaxMin "${FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN:-300}" \
    '{enabled: $enabled, prState: $prState, headSha: $headSha,
      verifySha: (.verifySha // ""), verifyReportSha: (.verifyReportSha // ""),
      requiredCi: $requiredCi, lastReviewSha: (.lastReviewSha // ""),
      openThreads: $openThreads, bounces: $bounces, bounceMax: $bounceMax,
      newFeedback: $newFeedback, lanes: $lanes, startedAt: (.verifyStartedAt // ""),
      now: $now, holdMaxMin: $holdMaxMin, deviceHoldMaxMin: $deviceHoldMaxMin}' 2>>"$LOG_FILE" || echo "")
  out=""
  if [[ -n "$facts" ]]; then
    out=$(node "$SCRIPT_DIR/lib/verify-decide.mjs" decide --facts "$facts" 2>>"$LOG_FILE" | tail -1 || true)
  fi
  action=$(echo "$out" | jq -r '.action // ""' 2>/dev/null || echo "")
  reason=$(echo "$out" | jq -r '.reason // ""' 2>/dev/null || echo "")
  if [[ -z "$action" ]]; then
    # Fail open, like the CodeRabbit gate: a broken decision module must never
    # strand a card, and evidence never gates. A PR that isn't open stays put.
    if [[ "$pr_state" != "OPEN" ]]; then
      action="skip"; reason="pr-${pr_state:-unknown}"
    else
      log "WARNING: verify-decide gave no usable decision for #$issue_num; promoting it (fail open)"
      action="promote"; reason="decide-error"
      # Every lane still pending is stopped (verify_stop_lanes) and reported as
      # cut off, never as running: no promotion carries a run into In Test.
      out=$(jq -nc --argjson lanes "$lanes" '{lanes: ($lanes | with_entries(
        if (.value | test("^(reported|timeout|unavailable|stale-branch|no-preview|skipped)(:|$)"; "i"))
        then . else .value = "skipped:decide-error" end))}' 2>/dev/null || echo '{}')
    fi
  fi
  log "Issue #$issue_num: Testing → $action ($reason)"
  case "$action" in
    skip)
      log "Issue #$issue_num: PR #$pr_num is ${pr_state:-unreadable}; leaving the card in Testing for the operator"
      ;;
    wait)
      # Shell / browser lanes past the hold cap while the device lane holds a
      # card that waits on CI or its threads (ADR-0113): released here too,
      # so they keep their 60 minutes whatever the card waits on.
      verify_release_lanes "$issue_num" "$head_sha" "$lanes" \
        "$(echo "$out" | jq -c '.released // {}' 2>/dev/null || echo '{}')"
      ;;
    init|work-lanes)
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would $action #$issue_num's verification round for ${head_sha:0:12}"
        return 0
      fi
      # The note recorded for this head (work-lanes), or rebuilt for a new one
      # (init), which begin_round then records.
      cr_note=$(verify_cr_note "$issue_num" "$head_sha" "$state_json")
      if [[ "$action" == "init" ]]; then
        verify_begin_round "$issue_num" "$head_sha" "$cr_note" "$state_json"
        log "Issue #$issue_num: verification round started for ${head_sha:0:12}"
      fi
      if verify_pr_platforms "$pr_num"; then
        verify_prepare "$issue_num" "$pr_num" "$pr_obj" "$pr_view" "$head_sha" "$VERIFY_DIFF_FILES" \
          "$VERIFY_PLATFORMS" "$cr_note" "$state_json"
      else
        log "WARNING: couldn't read PR #$pr_num's changed files; #$issue_num's betas and scenario wait for the next tick"
      fi
      # The lanes get the verification variant: a packages/shared/ change
      # reaches the web app too (ADR-0053, 5C). The betas above keep the plain one.
      if [[ "$action" == "work-lanes" ]]; then
        # Shell / browser lanes past the hold cap while the device lane still
        # holds the card (ADR-0113): stopped and recorded, so they are
        # terminal from now on and never started again this round.
        verify_release_lanes "$issue_num" "$head_sha" "$lanes" \
          "$(echo "$out" | jq -c '.released // {}' 2>/dev/null || echo '{}')"
        lanes="$VERIFY_RELEASED_LANES"
        verify_work_lanes "$issue_num" "$pr_num" "$head_sha" "$VERIFY_LANE_PLATFORMS" "$lanes" || true
      fi
      ;;
    hand-back)
      verify_hand_back "$item_id" "$issue_num" "$pr_num" "$head_sha" "$reason" "$state_json" \
        "$([[ "$threads" == "null" ]] || echo "$threads")" || true
      ;;
    promote)
      verify_promote "$item_id" "$issue_num" "$pr_num" "$head_sha" "$reason" \
        "$(echo "$out" | jq -c '.lanes // {}' 2>/dev/null || echo '{}')" "$state_json" "$comments_json" || true
      ;;
    *)
      log "WARNING: unknown verify-decide action '$action' for #$issue_num; leaving it for the next tick"
      ;;
  esac
  return 0
}

# The Testing sweep: every card in the Testing column, oldest issue first, with
# the per-card kill switches the other sweeps honour. Runs every --watch tick
# even with verification off: then it only drains (verify-decide promotes every
# card), which is what makes FACTORY_VERIFY=0 a safe rollback. A failed board
# query skips the sweep, never the In Test sweep after it. A pause set during
# this tick (a session limit hit by a scenario writer) stops it like any tick.
verify_sweep() {
  local testing_json count idx item item_id issue_num item_labels
  if ! testing_json=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "Testing" 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items 'Testing' failed (transient?); skipping the Testing sweep this tick"
    return 0
  fi
  count=$(echo "$testing_json" | jq 'length' 2>/dev/null || echo "0")
  [[ "$count" =~ ^[0-9]+$ ]] || count=0
  # Quiet when there is nothing to do and verification is off: that is every
  # tick today, and the log should read as it did before the stage existed.
  if [[ "$count" -eq 0 ]]; then
    [[ "$FACTORY_VERIFY" == "1" ]] && log "--watch Testing sweep: 0 item(s)"
    return 0
  fi
  log "--watch Testing sweep: $count item(s) (verification $([[ "$FACTORY_VERIFY" == "1" ]] && echo on || echo "off: draining"))"
  testing_json=$(echo "$testing_json" | jq -c 'sort_by(.issueNumber)' 2>/dev/null || echo "$testing_json")
  for ((idx=0; idx<count; idx++)); do
    if node "$SCRIPT_DIR/lib/state-cli.mjs" factory:paused? --state-file "$STATE_FILE" 2>/dev/null; then
      log "Factory paused during this tick; stopping the Testing sweep"
      return 0
    fi
    item=$(echo "$testing_json" | jq -c ".[${idx}]")
    item_id=$(echo "$item" | jq -r '.itemId')
    issue_num=$(echo "$item" | jq -r '.issueNumber')
    item_labels=$(echo "$item" | jq -r '.labels // [] | join(",")')
    if CARD_OPT_OUT=$(card_opted_out "$item_labels"); then
      log "Issue #$issue_num: skipping ($CARD_OPT_OUT)"; continue
    fi
    if [[ ",$item_labels," == *",support,"* ]]; then
      log "Issue #$issue_num: skipping (support label — nightly-support.sh owns these)"; continue
    fi
    verify_sweep_card "$item_id" "$issue_num" "$item_labels" || true
  done
  return 0
}

# ── --plan mode ─────────────────────────────────────────────────────────────
if [[ "$MODE_PLAN" -eq 1 ]]; then
  PROMPT_FILE="$SCRIPT_DIR/factory-plan-prompt.md"
  if [[ "$DRY_RUN" -eq 0 && ! -f "$PROMPT_FILE" ]]; then
    log "ERROR: prompt file missing: $PROMPT_FILE"
    exit 1
  fi

  # ── Plan-stage browser probe housekeeping (ADR-0071) ──────────────────────
  # Before anything else in the tick, in every phase: ends the probes that
  # can't go on and reaps probe branches nothing owns. Never fails the tick.
  plan_probe_housekeeping

  # ── Orphaned-Planning rescue sweep ──────────────────────────────────────────
  # "Planning" is a transient, factory-owned status: both the Ready sweep and
  # the replan sweep below park a card there only for the span of a single
  # claude invocation, then move it on (→ Plan Review, or → Blocked). Every
  # --plan tick holds the per-mode lock (logs/factory-plan.lock), so no other
  # planner can be mid-flight when this tick begins — which means ANY card
  # already sitting in Planning right now is an orphan a previous tick left
  # behind after dying between "→ Planning" and its follow-up move. That
  # happens when the tick is killed mid-transition (a launchd SIGTERM during
  # the set-status write stranded #418 this way), or when a claude call times
  # out / errors and the card is left parked at Planning. Planning is in
  # neither the Ready queue nor the Plan Review queue, so nothing else would
  # ever pick these up — we rescue them here, BEFORE the Ready sweep parks any
  # fresh card in Planning, which guarantees we only ever touch real orphans.
  #
  #   • plan comment present → the plan was produced; only the Planning →
  #     Plan Review hop is missing. Re-emit it. The replan sweep later in THIS
  #     same tick then handles any operator feedback already waiting on it.
  #   • no plan comment      → the planner never posted. Send the card back to
  #     Ready so this tick's Ready sweep re-plans from scratch, bumping the
  #     attempts counter (claude timeouts don't, so this is what bounds a
  #     persistently-dying card) so it ends up Blocked rather than looping.
  if RESCUE_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status Planning 2>>"$LOG_FILE"); then
    RESCUE_COUNT=$(echo "$RESCUE_JSON" | jq 'length' 2>/dev/null || echo "0")
    if ! [[ "$RESCUE_COUNT" =~ ^[0-9]+$ ]]; then RESCUE_COUNT=0; fi
    if [[ "$RESCUE_COUNT" -gt 0 ]]; then
      log "--plan rescue sweep: $RESCUE_COUNT orphaned Planning item(s) on the board"
    fi
    for ((IDX=0; IDX<RESCUE_COUNT; IDX++)); do
      ITEM=$(echo "$RESCUE_JSON" | jq ".[${IDX}]")
      ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
      ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
      ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')

      if CARD_OPT_OUT=$(card_opted_out "$ITEM_LABELS"); then
        log "Issue #$ISSUE_NUM: skipping rescue ($CARD_OPT_OUT)"
        continue
      fi

      if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
        log "Issue #$ISSUE_NUM: skipping rescue (support label — nightly-support.sh owns these)"
        continue
      fi

      if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
        log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM (rescue sweep); skipping"
        continue
      fi

      if issue_already_planned "$COMMENTS_JSON"; then
        if [[ "$DRY_RUN" -eq 1 ]]; then
          log "DRY-RUN: would rescue orphaned #$ISSUE_NUM (plan comment present) → Plan Review"
          continue
        fi
        log "Issue #$ISSUE_NUM: orphaned in Planning with a plan comment → restoring to Plan Review"
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        continue
      fi

      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would rescue orphaned #$ISSUE_NUM (no plan comment) → Ready"
        continue
      fi
      ATTEMPTS=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.attempts // 0' || echo "0")
      if [[ "$ATTEMPTS" -ge "$FACTORY_MAX_ATTEMPTS" ]]; then
        log "Issue #$ISSUE_NUM: orphaned in Planning, no plan comment, retry budget exhausted ($ATTEMPTS) → Blocked"
        # Idempotent: post the exhaustion notice at most once. If a prior tick
        # already posted it but the → Blocked transition then failed (leaving
        # the card in Planning with attempts still ≥5), this guard stops every
        # subsequent rescue tick re-posting the same comment. Same marker-based
        # check the issue_already_* helpers use.
        if ! echo "$COMMENTS_JSON" | jq -e \
            'any(.[]; .body | test("<!-- drafto-factory-retry-exhausted -->"))' >/dev/null 2>&1; then
          gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
            --body "🏭 **Planning stalled ($ATTEMPTS attempts).**

The factory kept starting to plan this issue but never managed to post a plan — \
claude timed out or the tick was killed mid-flight each time. Investigate via \
\`logs/factory/factory-agent-plan-*.log\` on the Mac mini, then run \
\`node scripts/lib/state-cli.mjs factory:reset-attempts $ISSUE_NUM\` and drag the \
card back to **Ready**.

<!-- drafto-factory-retry-exhausted -->" >>"$LOG_FILE" 2>&1 || true
        fi
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
      else
        log "Issue #$ISSUE_NUM: orphaned in Planning with no plan comment → returning to Ready for a fresh plan"
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Ready" || true
      fi
    done
  else
    log "WARNING: query-status-items Planning failed (transient?); skipping rescue sweep this tick"
  fi

  # Pull the Ready queue from the board. Transient lookup → skip this tick.
  if ! READY_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status Ready 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items Ready failed (transient?); skipping this --plan tick"
    exit 0
  fi
  READY_COUNT=$(echo "$READY_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$READY_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric READY_COUNT='$READY_COUNT'"
    exit 1
  fi
  log "--plan: $READY_COUNT Ready item(s) on the board"

  # PROMPT_TEXT is needed by BOTH the Ready loop and the Plan Review replan
  # sweep below. Load it once up front so the replan sweep still runs even
  # when there are zero Ready cards (an early-exit here would skip replans
  # entirely on a board that has only Plan Review work).
  PROMPT_TEXT=""
  if [[ "$DRY_RUN" -eq 0 ]]; then PROMPT_TEXT=$(cat "$PROMPT_FILE"); fi

  for ((IDX=0; IDX<READY_COUNT; IDX++)); do
    ITEM=$(echo "$READY_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')

    # `factory-pause` (or `driver:interactive`) on a single card opts that card
    # out of automation. The global pause flag covers the whole agent; this is
    # the per-card knob.
    if CARD_OPT_OUT=$(card_opted_out "$ITEM_LABELS"); then
      log "Issue #$ISSUE_NUM: skipping ($CARD_OPT_OUT)"
      continue
    fi

    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"
      continue
    fi

    log "Issue #$ISSUE_NUM: planning"

    if ! ISSUE_RECORD=$(fetch_issue_record "$ISSUE_NUM"); then
      log "ERROR: fetch_issue_record failed for #$ISSUE_NUM"
      continue
    fi
    if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
      log "ERROR: fetch_issue_comments failed for #$ISSUE_NUM"
      continue
    fi

    if issue_already_planned "$COMMENTS_JSON"; then
      log "Issue #$ISSUE_NUM: plan marker already present; advancing to Plan Review without re-invoking claude"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
      fi
      continue
    fi

    # Build the bundle (factory-bundle.mjs parses the spec out of the body).
    if ! BUNDLE=$(build_plan_bundle "$ISSUE_RECORD" "$COMMENTS_JSON"); then
      log "ERROR: build_plan_bundle failed for #$ISSUE_NUM"
      continue
    fi

    # Structural spec check before mutating board state. The parity override
    # (parity:infra-only) lets a no-app-platform change skip the
    # Affected-platforms requirement.
    SPEC=$(echo "$BUNDLE" | jq '.spec')
    SPEC_PARITY_OVERRIDE=$(echo "$BUNDLE" | jq -r '.parityOverride // ""')
    MISSING=$(spec_missing_section "$SPEC" "$SPEC_PARITY_OVERRIDE")
    if [[ -n "$MISSING" ]]; then
      log "Issue #$ISSUE_NUM: spec incomplete (missing: $MISSING)"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Spec problem: \`$MISSING\`.**

Please fix it using the [factory-feature template]\
(https://github.com/JakubAnderwald/drafto/issues/new?template=factory-feature.yml) \
and drag the card back to **Ready**.

See \`docs/features/dark-factory.md\` for the spec contract.

<!-- drafto-factory-spec-incomplete -->" >>"$LOG_FILE" 2>&1 \
          || log "WARNING: failed to post spec-incomplete comment on #$ISSUE_NUM"
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
          "$ISSUE_NUM" lastError "spec-incomplete: $MISSING" --state-file "$STATE_FILE" \
          >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi

    # Advance to Planning (Status field + label) so the operator can see
    # in-flight work without watching the launchd log. If this step fails the
    # card stays Ready and we'll retry next tick.
    if [[ "$DRY_RUN" -eq 0 ]]; then
      if ! transition_status "$ITEM_ID" "$ISSUE_NUM" "Planning"; then
        log "ERROR: failed to transition #$ISSUE_NUM to Planning; skipping"
        continue
      fi
    fi

    if [[ "$DRY_RUN" -eq 1 ]]; then
      # PII surface: the bundle includes the issue body + comments. The
      # rotating logs/factory/*.log files are 0600 + 30-day retention but we
      # still print bundles to stdout only, never tee'd into LOG_FILE.
      log "DRY-RUN: bundle for #$ISSUE_NUM (printed to stdout only; not logged)"
      echo "$BUNDLE"
      continue
    fi

    # The plan-stage browser probe: available or not (and why), and a staging
    # dir when it is. plan_probe_finalize settles the staging on every path
    # below.
    plan_probe_prepare "$ISSUE_NUM" "$BUNDLE"
    if [[ "$PLAN_PROBE_JSON" != "null" ]]; then
      if ! BUNDLE=$(build_plan_bundle "$ISSUE_RECORD" "$COMMENTS_JSON" "null" "$PLAN_PROBE_JSON"); then
        log "ERROR: build_plan_bundle (with the probe) failed for #$ISSUE_NUM"
        plan_probe_finalize "$ISSUE_NUM" discard
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Ready" || true
        continue
      fi
    fi

    CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
      "$PROMPT_TEXT" "$BUNDLE")
    log "Invoking claude for #$ISSUE_NUM (--plan, phase=$PHASE, effort=$FACTORY_PLAN_EFFORT, model=$FACTORY_MODEL, cap ${PLAN_CALL_TIMEOUT}s)"
    CLAUDE_OUTPUT_FILE=$(mktemp -t factory-agent-out.XXXXXX)
    CLAUDE_START_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    EXIT_CODE=0
    CLAUDE_CALL_TIMEOUT_SEC="$PLAN_CALL_TIMEOUT" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --effort "$FACTORY_PLAN_EFFORT" --no-chrome --strict-mcp-config --model "$FACTORY_MODEL" \
        >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?
    # A run that failed produced no plan to probe for.
    [[ $EXIT_CODE -eq 0 ]] || plan_probe_finalize "$ISSUE_NUM" discard

    if [[ $EXIT_CODE -eq 124 ]]; then
      log "WARNING: claude timed out (>${PLAN_CALL_TIMEOUT}s) for #$ISSUE_NUM --plan — skipping; next tick retries"
      rm -f "$CLAUDE_OUTPUT_FILE"
      # Leave card at Planning; the next tick's rescue sweep (top of --plan)
      # returns it to Ready — it has no plan comment yet — so planning restarts.
      continue
    elif [[ $EXIT_CODE -ne 0 ]]; then
      log "ERROR: claude exited non-zero ($EXIT_CODE) for #$ISSUE_NUM --plan"
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      # Session limit? Pause until reset instead of burning the retry budget.
      # Return the card to Ready first: a card left in Planning with no plan
      # comment gets its attempts bumped by the next tick's rescue sweep.
      if check_session_limit "$REPO_ROOT" "$CLAUDE_START_ISO"; then
        rm -f "$CLAUDE_OUTPUT_FILE"
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Ready" || true
        pause_for_session_limit
        log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
        exit 0
      fi
      rm -f "$CLAUDE_OUTPUT_FILE"
      # Bump the retry counter; if we exceed budget the next tick will refuse
      # to invoke claude.
      ATTEMPTS=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.attempts // 0' || echo "0")
      if [[ "$ATTEMPTS" -ge "$FACTORY_MAX_ATTEMPTS" ]]; then
        log "Issue #$ISSUE_NUM: retry budget exhausted ($ATTEMPTS attempts); advancing to Blocked"
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Planning retry budget exhausted ($ATTEMPTS attempts).**

The factory tried to plan this issue $ATTEMPTS times and each invocation \
of claude failed. Investigate via \`logs/factory/factory-agent-plan-*.log\` \
on the Mac mini, then run \`node scripts/lib/state-cli.mjs factory:reset-attempts $ISSUE_NUM\` \
and drag the card back to **Ready** to retry.

<!-- drafto-factory-retry-exhausted -->" >>"$LOG_FILE" 2>&1 || true
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
      fi
      continue
    fi

    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
    followup_file_from_output "$ISSUE_NUM" plan "$CLAUDE_OUTPUT_FILE"
    # Strict regex matches the prompt's contract. Anything looser would let
    # mid-stream reasoning that quotes `issue=` slip through and corrupt state.
    SUMMARY_LINE=$(grep -E '^issue=[0-9]+ action=[a-z]+ plan-comment=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
    rm -f "$CLAUDE_OUTPUT_FILE"
    if [[ -z "$SUMMARY_LINE" ]]; then
      log "WARNING: no well-formed summary line returned by claude for #$ISSUE_NUM --plan"
      plan_probe_finalize "$ISSUE_NUM" discard
      # Don't transition; next tick will retry. Bump attempts so we eventually
      # surface this to the operator.
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      continue
    fi
    log "Claude summary: $SUMMARY_LINE"
    ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')
    # Pushes the probe the planner asked for, once there is a plan to probe.
    plan_probe_finalize "$ISSUE_NUM" "$ACTION"

    case "$ACTION" in
      planned)
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
          "$ISSUE_NUM" lastPlanAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      blocked)
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
          "$ISSUE_NUM" lastError "planner returned blocked" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      noop)
        # Idempotency hit: marker comment already existed when claude looked.
        # Advance to Plan Review anyway (the marker IS the plan-posted signal).
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        ;;
      *)
        log "WARNING: unrecognised action '$ACTION' from claude for #$ISSUE_NUM --plan"
        ;;
    esac
    # The plan's size estimate → the factory-oversize label (ADR-0083). A noop
    # found a plan an earlier tick posted, which may not be labelled yet.
    case "$ACTION" in planned | noop) plan_size_label "$ISSUE_NUM" "$ITEM_LABELS" ;; esac
  done

  # ── Plan Review sweep: in-place replan on new OWNER comments ──────────────
  # The Ready sweep handled first-time planning. Now scan Plan Review cards
  # for operator feedback. A new OWNER comment triggers a re-invocation that
  # edits the existing plan comment in place. OWNER alone isn't enough:
  # support-agent step 4.5 forwards email replies under the Mac mini's gh
  # identity, so unacked_owner_comments runs every comment through the
  # support-forward gate, given $ISSUE_NUM for the reporter check. A forward
  # replans only when its provenance marker names an allowlisted sender
  # (ADR-0066). Acked comment IDs are stamped into the plan body so a
  # successful replan doesn't loop.
  if ! REVIEW_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "Plan Review" 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items 'Plan Review' failed (transient?); skipping replan sweep this tick"
    log "=== factory-agent --plan completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi
  REVIEW_COUNT=$(echo "$REVIEW_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$REVIEW_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric REVIEW_COUNT='$REVIEW_COUNT'"
    exit 1
  fi
  log "--plan replan sweep: $REVIEW_COUNT Plan Review item(s) on the board"

  for ((IDX=0; IDX<REVIEW_COUNT; IDX++)); do
    ITEM=$(echo "$REVIEW_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')

    if card_opted_out "$ITEM_LABELS" >/dev/null; then
      continue
    fi

    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"
      continue
    fi

    if ! ISSUE_RECORD=$(fetch_issue_record "$ISSUE_NUM"); then
      log "WARNING: fetch_issue_record failed for #$ISSUE_NUM (replan sweep); skipping"
      continue
    fi
    if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
      log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM (replan sweep); skipping"
      continue
    fi

    PLAN_COMMENT_JSON=$(extract_plan_comment "$COMMENTS_JSON")
    if [[ -z "$PLAN_COMMENT_JSON" || "$PLAN_COMMENT_JSON" == "null" ]]; then
      # Card sits in Plan Review with no plan comment — likely operator-driven
      # state (e.g. moved manually without ever running --plan). Skip; the
      # Ready sweep is the right place to (re-)plan from scratch.
      continue
    fi
    PLAN_COMMENT_ID=$(echo "$PLAN_COMMENT_JSON" | jq -r '.id | tostring')
    PLAN_CREATED_AT=$(echo "$PLAN_COMMENT_JSON" | jq -r '.createdAt')
    PLAN_BODY=$(echo "$PLAN_COMMENT_JSON" | jq -r '.body')
    # Keep factory-oversize in step with the plan on every tick, from what was
    # just read (ADR-0083): a label edit that failed, or a label created
    # since, is caught up without waiting for another replan.
    plan_size_label "$ISSUE_NUM" "$ITEM_LABELS" "$PLAN_BODY"

    # /split (ADR-0104), before any replan: the operator's `/split` comment
    # files the plan's Proposed split as sub-cards, and the card leaves Plan
    # Review for Backlog. A card already split (its label and its split
    # comment) that is back in Plan Review only goes back to Backlog.
    ACKED_JSON=$(extract_acked_comment_ids "$PLAN_BODY")
    if [[ -z "$ACKED_JSON" ]]; then ACKED_JSON='[]'; fi
    if [[ "${FACTORY_SPLIT:-1}" -eq 1 ]]; then
      if [[ ",$ITEM_LABELS," == *",$SPLIT_LABEL,"* ]] \
          && comments_have_marker "$COMMENTS_JSON" "drafto-factory-split:$PLAN_COMMENT_ID"; then
        log "Issue #$ISSUE_NUM: already split ($SPLIT_LABEL); moving it back to Backlog"
        [[ "$DRY_RUN" -eq 1 ]] || split_park_parent "$ITEM_ID" "$ISSUE_NUM"
        continue
      fi
      SPLIT_TRIGGERS=$(split_trigger_ids "$COMMENTS_JSON" "$PLAN_CREATED_AT" "$ISSUE_NUM" "$ACKED_JSON") || SPLIT_TRIGGERS="[]"
      if [[ "$(echo "$SPLIT_TRIGGERS" | jq 'length' 2>/dev/null || echo 0)" != "0" ]]; then
        split_card "$ITEM_ID" "$ISSUE_NUM" "$ISSUE_RECORD" "$PLAN_COMMENT_JSON" "$SPLIT_TRIGGERS"
        continue
      fi
    fi

    UNACKED_JSON=$(unacked_owner_comments "$COMMENTS_JSON" "$PLAN_CREATED_AT" "$ACKED_JSON" "$ISSUE_NUM")
    # A /split directive is never replan feedback: with FACTORY_SPLIT=1
    # split_card handles it above, and one a split already answered stays
    # answered even with the knob off.
    if [[ "${FACTORY_SPLIT:-1}" -eq 1 ]]; then
      UNACKED_JSON=$(split_drop_directives "$COMMENTS_JSON" "$UNACKED_JSON" all)
    else
      UNACKED_JSON=$(split_drop_directives "$COMMENTS_JSON" "$UNACKED_JSON")
    fi
    UNACKED_COUNT=$(echo "$UNACKED_JSON" | jq 'length' 2>/dev/null || echo "0")
    # A finished plan-stage probe the plan hasn't folded in yet is a trigger of
    # its own, with no comment to answer (ADR-0071). Its report and notices
    # carry a drafto-factory marker, so they never count as feedback above.
    PROBE_FOLD_JSON=$(plan_probe_fold_due "$ISSUE_NUM" "$COMMENTS_JSON")
    [[ -n "$PROBE_FOLD_JSON" ]] || PROBE_FOLD_JSON="null"
    if [[ "$UNACKED_COUNT" -eq 0 && "$PROBE_FOLD_JSON" == "null" ]]; then
      continue
    fi

    if [[ "$PROBE_FOLD_JSON" != "null" ]]; then
      log "Issue #$ISSUE_NUM: plan probe $(echo "$PROBE_FOLD_JSON" | jq -r '.probeId') ended ($(echo "$PROBE_FOLD_JSON" | jq -r '.status')) → replanning in place to fold it in"
    fi
    [[ "$UNACKED_COUNT" -eq 0 ]] || log "Issue #$ISSUE_NUM: $UNACKED_COUNT unacked OWNER comment(s) → replanning in place"

    # One reply per trigger comment that needs an answer, built here once for
    # the planner's bundle and the reply check after its run.
    PLAN_REPLY_MARKERS=$(reply_markers_for \
      "$(echo "$COMMENTS_JSON" | jq -c --argjson t "$UNACKED_JSON" '[.[] | select((.id | tostring) as $i | $t | index($i))]')" \
      "drafto-factory-plan-reply-")
    REPLAN_JSON=$(jq -n \
      --arg id "$PLAN_COMMENT_ID" \
      --arg issueNum "$ISSUE_NUM" \
      --arg body "$PLAN_BODY" \
      --argjson triggers "$UNACKED_JSON" \
      --arg replyDir "$(reply_dir_for "$ISSUE_NUM")" \
      --argjson replyMarkers "$PLAN_REPLY_MARKERS" \
      '{
         planCommentId: $id,
         planCommentUrl: ("https://github.com/JakubAnderwald/drafto/issues/" + $issueNum + "#issuecomment-" + $id),
         planCommentBody: $body,
         triggerCommentIds: $triggers,
         replyMarkers: $replyMarkers,
         replyDir: $replyDir
       }')

    if ! BUNDLE=$(build_plan_bundle "$ISSUE_RECORD" "$COMMENTS_JSON" "$REPLAN_JSON"); then
      log "ERROR: build_plan_bundle (replan) failed for #$ISSUE_NUM"
      continue
    fi
    if [[ "$DRY_RUN" -eq 0 ]]; then
      plan_probe_prepare "$ISSUE_NUM" "$BUNDLE" "$PROBE_FOLD_JSON"
      if [[ "$PLAN_PROBE_JSON" != "null" ]] \
          && ! BUNDLE=$(build_plan_bundle "$ISSUE_RECORD" "$COMMENTS_JSON" "$REPLAN_JSON" "$PLAN_PROBE_JSON"); then
        log "ERROR: build_plan_bundle (replan, with the probe) failed for #$ISSUE_NUM"
        plan_probe_finalize "$ISSUE_NUM" discard
        continue
      fi
    fi

    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: replan bundle for #$ISSUE_NUM (printed to stdout only; not logged)"
      echo "$BUNDLE"
      continue
    fi

    # Transition to Planning so an observer can see in-flight work, just like
    # the Ready path. If it fails we still try — claude can edit the comment
    # without a status hop, but the board state would be confusing without it.
    if ! transition_status "$ITEM_ID" "$ISSUE_NUM" "Planning"; then
      log "WARNING: failed to transition #$ISSUE_NUM Plan Review → Planning for replan; continuing anyway"
    fi

    CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
      "$PROMPT_TEXT" "$BUNDLE")
    reset_reply_dir "$ISSUE_NUM"
    POSTED_REPLY_IDS=" "
    # Counted before the run, so a run that is killed still counts towards the
    # fold cap and a planner that never acks can't replan every tick.
    if [[ "$PROBE_FOLD_JSON" != "null" ]]; then
      plan_probe fold-begin --issue "$ISSUE_NUM" >>"$LOG_FILE" || true
    fi
    log "Invoking claude for #$ISSUE_NUM (--plan replan, phase=$PHASE, effort=$FACTORY_PLAN_EFFORT, model=$FACTORY_MODEL, cap ${PLAN_CALL_TIMEOUT}s)"
    CLAUDE_OUTPUT_FILE=$(mktemp -t factory-agent-out.XXXXXX)
    CLAUDE_START_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    EXIT_CODE=0
    CLAUDE_CALL_TIMEOUT_SEC="$PLAN_CALL_TIMEOUT" \
      node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --effort "$FACTORY_PLAN_EFFORT" --no-chrome --strict-mcp-config --model "$FACTORY_MODEL" \
        >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?

    # Whatever the run returned, a trigger it acked has been handled, so it
    # gets its reply now, before any early exit.
    plan_reply_check "$ISSUE_NUM" "$PLAN_REPLY_MARKERS"
    # A fold the plan now acks is done; a failed run produced no plan to probe.
    if [[ "$PROBE_FOLD_JSON" != "null" ]]; then
      plan_probe_fold_end "$ISSUE_NUM" "$(echo "$PROBE_FOLD_JSON" | jq -r '.probeId')"
    fi
    [[ $EXIT_CODE -eq 0 ]] || plan_probe_finalize "$ISSUE_NUM" discard

    if [[ $EXIT_CODE -eq 124 ]]; then
      log "WARNING: claude timed out (>${PLAN_CALL_TIMEOUT}s) for #$ISSUE_NUM --plan replan — skipping; next tick retries"
      rm -f "$CLAUDE_OUTPUT_FILE"
      # Restore Plan Review status so the operator's card doesn't appear stuck
      # in Planning forever.
      transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
      continue
    elif [[ $EXIT_CODE -ne 0 ]]; then
      log "ERROR: claude exited non-zero ($EXIT_CODE) for #$ISSUE_NUM --plan replan"
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
      # Session limit? Pause until reset instead of burning the retry budget.
      # Card is already restored to Plan Review above.
      if check_session_limit "$REPO_ROOT" "$CLAUDE_START_ISO"; then
        rm -f "$CLAUDE_OUTPUT_FILE"
        pause_for_session_limit
        log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
        exit 0
      fi
      rm -f "$CLAUDE_OUTPUT_FILE"
      ATTEMPTS=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.attempts // 0' || echo "0")
      if [[ "$ATTEMPTS" -ge "$FACTORY_MAX_ATTEMPTS" ]]; then
        log "Issue #$ISSUE_NUM: replan retry budget exhausted ($ATTEMPTS attempts); advancing to Blocked"
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Replan retry budget exhausted ($ATTEMPTS attempts).**

The factory tried to revise the plan $ATTEMPTS times and each invocation \
of claude failed. Investigate via \`logs/factory/factory-agent-plan-*.log\` \
on the Mac mini, then run \`node scripts/lib/state-cli.mjs factory:reset-attempts $ISSUE_NUM\` \
and drag the card back to **Plan Review** (or **Ready** for a full restart).

<!-- drafto-factory-retry-exhausted -->" >>"$LOG_FILE" 2>&1 || true
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        # No replan will come for these comments now.
        plan_reply_check "$ISSUE_NUM" "$PLAN_REPLY_MARKERS" 1
      fi
      continue
    fi

    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
    followup_file_from_output "$ISSUE_NUM" replan "$CLAUDE_OUTPUT_FILE"
    SUMMARY_LINE=$(grep -E '^issue=[0-9]+ action=[a-z]+ plan-comment=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
    rm -f "$CLAUDE_OUTPUT_FILE"
    if [[ -z "$SUMMARY_LINE" ]]; then
      log "WARNING: no well-formed summary line returned by claude for #$ISSUE_NUM --plan replan"
      plan_probe_finalize "$ISSUE_NUM" discard
      transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      continue
    fi
    log "Claude summary (replan): $SUMMARY_LINE"
    ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')
    plan_probe_finalize "$ISSUE_NUM" "$ACTION"

    case "$ACTION" in
      replanned)
        # Claude edited the existing comment in place and appended ack markers.
        # Card returns to Plan Review for the operator to look again.
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
          "$ISSUE_NUM" lastReplanAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      blocked)
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
          "$ISSUE_NUM" lastError "replanner returned blocked" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        # The card leaves Plan Review, so no replan will answer these comments.
        plan_reply_check "$ISSUE_NUM" "$PLAN_REPLY_MARKERS" 1
        ;;
      noop)
        # Claude decided no plan change was warranted (e.g. the operator's
        # comment was a thank-you). The prompt contract still required Claude
        # to PATCH the plan comment with the ack markers appended, so the
        # next tick will not re-trigger on the same comments. If Claude
        # skipped the PATCH we'd loop — surface that loudly.
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        ;;
      planned)
        # Tolerated: a planner that posted a fresh comment instead of editing.
        # Treat like first-plan completion.
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      *)
        log "WARNING: unrecognised replan action '$ACTION' for #$ISSUE_NUM"
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Plan Review" || true
        ;;
    esac
    # The revised plan's size estimate → the factory-oversize label (ADR-0083).
    case "$ACTION" in planned | replanned) plan_size_label "$ISSUE_NUM" "$ITEM_LABELS" ;; esac
  done

  log "=== factory-agent --plan completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── --implement mode ────────────────────────────────────────────────────────
# implement_handle_result — everything --implement does with a finished claude
# run: the exit code (timeout, session limit, other failure), the summary line,
# then the action it reports (implemented, noop, blocked, incomplete, declined,
# anything else). The loop body calls it straight after run-claude.mjs. Moved
# here verbatim from that loop, so the detached runs of ADR-0085 can hand a
# collected run to the same tested code; `return 0` is where the loop said
# `continue`. A session limit still ends the whole tick (`exit 0`). It takes no
# arguments. Every global it reads is set by the loop body for this card:
#   ISSUE_NUM ITEM_ID ITEM_LABELS          the card
#   SLOT WT_PATH                           its worktree slot and path
#   EXIT_CODE CLAUDE_OUTPUT_FILE           the run's exit code and stdout file
#                                          (the file is removed here)
#   CLAUDE_START_ISO IMPL_START_EPOCH      when the run started
#   IMPL_RESUMED IMPL_SESSION_ID           set by implement_resume_decide
#   IMPL_TASK_KEY IMPL_FEEDBACK_DIGEST
#   PRE_HEAD_OID PRE_HEAD_KNOWN            the PR head at this run's start
#   CHAIN_PRE_HEAD_OID CHAIN_PRE_HEAD_KNOWN  ... and at the resume chain's start
#   PRIOR_PR COMMENTS_JSON BUNDLE          the open PR, comments and bundle
#   AFFECTED PARITY_OVERRIDE               the parity post-check's inputs
#   IS_REVISION FEEDBACK_CONSUMED_AT REPLY_MARKERS  revision feedback
#   IMPLEMENT_TIMEOUT_SEC SCRIPT_DIR STATE_FILE LOG_FILE MODE_NAME START_TIME
# It also sets these globals, as the loop did: SUMMARY_LINE ACTION PR_URL
# NOW_ISO FEEDBACK_MARK PR_OBJ PR_NUM POST_HEAD_OID CLAIM_HEAD CLAIM_SINCE
# CLAIM_JSON LOCAL_HEAD DECLINE_SHOWN_SHA DECLINE_NOW_SHA.
implement_handle_result() {
    if [[ $EXIT_CODE -eq 124 ]]; then
      log "WARNING: claude timed out (>${IMPLEMENT_TIMEOUT_SEC}s) for #$ISSUE_NUM; keeping slot for retry"
      # Whatever it printed before the kill, before the file goes.
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      rm -f "$CLAUDE_OUTPUT_FILE"
      # A fresh run's session may be resumed by the next attempt (ADR-0084).
      # A resumed one never is: one resume per timeout chain.
      if [[ "$IMPL_RESUMED" -eq 0 ]]; then
        implement_mark_resumable "$ISSUE_NUM" "$WT_PATH" "$IMPL_SESSION_ID" "$IMPL_TASK_KEY" \
          "$CHAIN_PRE_HEAD_OID" "$CHAIN_PRE_HEAD_KNOWN" "timed out" "$IMPL_FEEDBACK_DIGEST"
      fi
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      return 0
    elif [[ $EXIT_CODE -ne 0 ]]; then
      log "ERROR: claude exited non-zero ($EXIT_CODE) for #$ISSUE_NUM --implement"
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      # Session limit? Pause until reset instead of burning the retry budget.
      # Keep the slot + worktree (as the timeout branch does) so the resumed
      # tick reuses the warm worktree; the card stays In Progress.
      if check_session_limit "$WT_PATH" "$CLAUDE_START_ISO" "$IMPL_SESSION_ID"; then
        rm -f "$CLAUDE_OUTPUT_FILE"
        # The limit stopped the session, not the card: record it for the run
        # after the reset to resume, a resumed one included (ADR-0084).
        implement_mark_resumable "$ISSUE_NUM" "$WT_PATH" "$IMPL_SESSION_ID" "$IMPL_TASK_KEY" \
          "$CHAIN_PRE_HEAD_OID" "$CHAIN_PRE_HEAD_KNOWN" "session limit" "$IMPL_FEEDBACK_DIGEST"
        log "Issue #$ISSUE_NUM: session limit — keeping slot $SLOT + worktree; card stays In Progress for resume"
        pause_for_session_limit
        log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
        exit 0
      fi
      rm -f "$CLAUDE_OUTPUT_FILE"
      # A resume that never got going (the CLI or the API refused the restored
      # session) is the factory's failure, not the card's: no attempt, and the
      # next tick runs fresh, its record already cleared.
      if [[ "$IMPL_RESUMED" -eq 1 ]] \
         && implement_resume_never_started "$IMPL_SESSION_ID" "$CLAUDE_START_ISO" "$IMPL_START_EPOCH"; then
        log "Issue #$ISSUE_NUM: resumed session $IMPL_SESSION_ID never started (exit $EXIT_CODE); no attempt spent, the next tick runs a fresh session"
        return 0
      fi
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      return 0
    fi

    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
    if [[ "${IS_REVISION:-0}" -eq 1 ]]; then
      followup_file_from_output "$ISSUE_NUM" revise "$CLAUDE_OUTPUT_FILE"
    else
      followup_file_from_output "$ISSUE_NUM" implement "$CLAUDE_OUTPUT_FILE"
    fi
    SUMMARY_LINE=$(grep -E '^issue=[0-9]+ action=[a-z]+ pr=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
    rm -f "$CLAUDE_OUTPUT_FILE"
    if [[ -z "$SUMMARY_LINE" ]]; then
      if [[ "$IMPL_RESUMED" -eq 1 ]] \
         && implement_resume_never_started "$IMPL_SESSION_ID" "$CLAUDE_START_ISO" "$IMPL_START_EPOCH"; then
        log "Issue #$ISSUE_NUM: resumed session $IMPL_SESSION_ID never started (no summary line); no attempt spent, the next tick runs a fresh session"
        return 0
      fi
      log "WARNING: no well-formed summary line from claude for #$ISSUE_NUM; keeping slot for retry"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      return 0
    fi
    log "Claude summary: $SUMMARY_LINE"
    ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')
    PR_URL=$(echo "$SUMMARY_LINE" | sed -E 's/.*pr=([^ ]+).*/\1/')

    # A collected detached run (ADR-0085) is marked at its own end, as a
    # synchronous run is, not at the later tick that collected it: feedback
    # posted in between stays newer than the mark and is picked up next.
    NOW_ISO="${IMPL_END_ISO:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
    # On a revision run, mark as consumed only the feedback this run was given.
    # A comment posted while it ran (a scenario run can take most of the cap)
    # stays newer than the mark, so the In Test sweep picks it up next instead
    # of it being dropped unread.
    FEEDBACK_MARK="$NOW_ISO"
    if [[ "$IS_REVISION" -eq 1 && -n "$FEEDBACK_CONSUMED_AT" ]]; then
      FEEDBACK_MARK="$FEEDBACK_CONSUMED_AT"
    fi
    case "$ACTION" in
      implemented)
        PR_OBJ=$(find_prior_pr "$ISSUE_NUM")
        if [[ -z "$PR_OBJ" || "$PR_OBJ" == "null" ]]; then
          log "WARNING: #$ISSUE_NUM action=implemented but no PR on head factory/issue-$ISSUE_NUM; keeping slot for retry"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          return 0
        fi
        PR_NUM=$(echo "$PR_OBJ" | jq -r '.number')
        # Did the work actually land? An agent whose worktree does not descend
        # from the PR head gets its push rejected, and has historically still
        # reported action=implemented — which advanced the card AND marked the
        # reporter's feedback consumed, losing the change request silently.
        # Trust GitHub's head OID, not the agent's self-report.
        if [[ "$PRE_HEAD_KNOWN" -eq 0 ]]; then
          log "WARNING: #$ISSUE_NUM: the PR head before this run is unknown, so action=implemented cannot be verified; not advancing this tick"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          return 0
        fi
        # Progress is judged for the whole chain: a resumed run whose stopped
        # predecessor already pushed the work has moved the PR from the chain's
        # baseline even when it pushes nothing more (ADR-0084).
        if [[ -n "$CHAIN_PRE_HEAD_OID" ]]; then
          POST_HEAD_OID=$(pr_head_oid "$PR_NUM")
          if [[ -z "$POST_HEAD_OID" ]]; then
            log "WARNING: #$ISSUE_NUM: could not read PR #$PR_NUM head OID; not advancing this tick"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            return 0
          fi
          if [[ "$POST_HEAD_OID" == "$CHAIN_PRE_HEAD_OID" ]]; then
            log "ERROR: #$ISSUE_NUM claimed action=implemented but PR #$PR_NUM head is unchanged (${CHAIN_PRE_HEAD_OID:0:12}); treating as a failed attempt"
            if ! echo "$COMMENTS_JSON" | jq -e 'any(.[]?; (.body // "") | contains("drafto-factory-head-unchanged"))' >/dev/null 2>&1; then
              gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
                --body "🏭 **A revision run reported success but pushed nothing.**

PR #$PR_NUM is still at \`${CHAIN_PRE_HEAD_OID:0:12}\`, so the requested change is *not* on the \
PR. The card stays In Progress and your feedback is left unconsumed, so the next attempt \
still sees it. If this repeats until the retry budget is exhausted, the card moves to \
**Blocked** for a human.

<!-- drafto-factory-head-unchanged -->" >>"$LOG_FILE" 2>&1 || true
            fi
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            return 0
          fi
        fi
        # Parity / phase post-check. implement_parity_gate parks a violation in
        # Blocked (slot released, worktree removed) and skips it when
        # `gh pr diff` fails; the revision noop on an unshown head runs the same.
        # The worktree's own commits must be on the PR too: a resumed run that
        # committed more after its predecessor pushed, then reported success
        # without pushing, moved the PR from the chain's baseline all the same.
        # Checked against the PR head now, never the agent's word (#842 review).
        if [[ -z "$CHAIN_PRE_HEAD_OID" ]]; then
          POST_HEAD_OID=$(pr_head_oid "$PR_NUM")
        fi
        if ! implement_head_landed "$WT_PATH" "$ISSUE_NUM" "$POST_HEAD_OID"; then
          log "ERROR: #$ISSUE_NUM claimed action=implemented but the worktree's commits aren't all on PR #$PR_NUM (PR head ${POST_HEAD_OID:0:12}); not advancing, feedback left unconsumed"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          return 0
        fi
        if ! implement_parity_gate "$ITEM_ID" "$ISSUE_NUM" "$SLOT" "$PR_NUM" \
            "$AFFECTED" "$PARITY_OVERRIDE"; then
          return 0
        fi
        # Migration versions (ADR-0079): move this PR's off any an older open
        # PR already adds, and the ones this run added off any open PR's. A
        # revision reuses the head read above and names the head before the
        # run; a fresh PR has neither, so every migration it adds is this
        # run's. The bundle's claims spare a second sweep of the open PRs, but
        # only when they are all of them (claimedComplete): the bundle shapes
        # the list for the model and may drop a claim, and then the post-check
        # sweeps itself. Never blocks; the card goes on either way.
        CLAIM_HEAD=""
        CLAIM_SINCE="all"
        if [[ -n "$CHAIN_PRE_HEAD_OID" ]]; then
          CLAIM_HEAD="$POST_HEAD_OID"
          CLAIM_SINCE="$CHAIN_PRE_HEAD_OID"
        fi
        CLAIM_JSON=$(jq -c 'if .migrations.claimedComplete == true then (.migrations.claimed | map({pr, file})) else empty end' <<<"$BUNDLE" 2>/dev/null || echo "")
        implement_migration_claim_check "$ISSUE_NUM" "$PR_NUM" "$CLAIM_HEAD" "$CLAIM_SINCE" "$CLAIM_JSON"
        # Happy path: advance to In Review. KEEP slot + worktree for --watch.
        # Advancing lastFeedbackAt to FEEDBACK_MARK marks the comments this run
        # applied as consumed, so a revision we just applied can't re-trigger
        # next tick.
        transition_status "$ITEM_ID" "$ISSUE_NUM" "In Review" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastImplementAt "$NOW_ISO" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastFeedbackAt "$FEEDBACK_MARK" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        # A new In Review stint starts here, with a fresh behind-main budget (ADR-0070).
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" branchUpdates "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        if [[ "$IS_REVISION" -eq 1 ]]; then
          log "Issue #$ISSUE_NUM: revision pushed → In Review (PR $PR_URL; slot $SLOT retained)"
          # Each feedback comment gets its own reply saying what changed, even
          # when the change answers it: the new In Test scenario comes later.
          revise_replies_check "$ISSUE_NUM" \
            "$(echo "$PRIOR_PR" | jq -r '.number // ""' 2>/dev/null || echo "")" \
            "$REPLY_MARKERS" implemented
        else
          log "Issue #$ISSUE_NUM: advanced to In Review (PR $PR_URL; slot $SLOT retained for --watch)"
        fi
        ;;
      noop)
        if [[ "$IS_REVISION" -eq 1 ]]; then
          # A genuine no-op commits nothing, so the worktree must still sit on
          # the PR head. If it has moved, work WAS committed and simply never
          # landed — the same false success as a bogus action=implemented, and
          # indistinguishable from it by PR head alone (unchanged either way).
          if [[ "$PRE_HEAD_KNOWN" -eq 0 ]]; then
            log "WARNING: #$ISSUE_NUM: the PR head before this run is unknown, so action=noop cannot be verified; not advancing this tick"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            return 0
          fi
          LOCAL_HEAD=$(git -C "$WT_PATH" rev-parse HEAD 2>>"$LOG_FILE" || echo "")
          # Only "ahead of / diverged from" the PR head means work was committed
          # and never landed. A worktree merely BEHIND the PR head (someone else
          # pushed) is not this failure, and treating it as one would burn the
          # retry budget on a run that correctly did nothing.
          if [[ -n "$PRE_HEAD_OID" && -n "$LOCAL_HEAD" && "$LOCAL_HEAD" != "$PRE_HEAD_OID" ]] \
             && ! git -C "$WT_PATH" merge-base --is-ancestor "$LOCAL_HEAD" "$PRE_HEAD_OID" 2>>"$LOG_FILE"; then
            log "ERROR: #$ISSUE_NUM returned action=noop but the worktree HEAD (${LOCAL_HEAD:0:12}) differs from the PR head (${PRE_HEAD_OID:0:12}) — work was committed and not landed; treating as a failed attempt"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            return 0
          fi
          # The feedback needed no code change. When the PR head is the one shown
          # at In Test, the existing PR + preview are still valid, so re-present
          # them; any other head goes through In Review first
          # (revision_noop_route). The PR number comes from bash's own lookup,
          # not the directive's pr=.
          revision_noop_route "$ISSUE_NUM" "$ITEM_ID" "$SLOT" "$PRE_HEAD_OID" "$ITEM_LABELS" \
            "$(echo "$PRIOR_PR" | jq -r '.number // ""' 2>/dev/null || echo "")" \
            "$REPLY_MARKERS" "$FEEDBACK_MARK" "$AFFECTED" "$PARITY_OVERRIDE"
        else
          # Fresh idempotency hit: a PR already exists from a prior attempt.
          PR_OBJ=$(find_prior_pr "$ISSUE_NUM")
          if [[ -z "$PR_OBJ" || "$PR_OBJ" == "null" ]]; then
            log "WARNING: #$ISSUE_NUM action=noop but no PR found; keeping slot for retry"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            return 0
          fi
          PR_URL=$(echo "$PR_OBJ" | jq -r '.url')
          # An earlier attempt opened this PR and stopped (a timeout) before
          # its migration post-check (ADR-0079). The PR is this card's first,
          # so every migration it adds counts as this card's run's ("all").
          implement_migration_claim_check "$ISSUE_NUM" "$(echo "$PR_OBJ" | jq -r '.number')" "" "all" ""
          transition_status "$ITEM_ID" "$ISSUE_NUM" "In Review" || true
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastFeedbackAt "$NOW_ISO" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" branchUpdates "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          log "Issue #$ISSUE_NUM: noop (PR $PR_URL already open); advanced to In Review"
        fi
        ;;
      blocked)
        implement_park_blocked "$ITEM_ID" "$ISSUE_NUM" "$SLOT" "implementer returned blocked"
        ;;
      incomplete)
        # The implementer reached its soft deadline with work left and stopped
        # cleanly, its work committed locally (ADR-0084). Like a timeout: the
        # slot and worktree stay, the attempt is spent, and a fresh run's
        # session is recorded for the next attempt to resume.
        log "Issue #$ISSUE_NUM: implementer stopped at its soft deadline (action=incomplete); keeping slot $SLOT for retry"
        if [[ "$IMPL_RESUMED" -eq 0 ]]; then
          implement_mark_resumable "$ISSUE_NUM" "$WT_PATH" "$IMPL_SESSION_ID" "$IMPL_TASK_KEY" \
            "$CHAIN_PRE_HEAD_OID" "$CHAIN_PRE_HEAD_KNOWN" "action=incomplete" "$IMPL_FEEDBACK_DIGEST"
        fi
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
      declined)
        # Revision feedback the implementer declined as outside the approved
        # plan, with the PR left as it was (ADR-0058). It goes back where the
        # reporter tests and ships, with the reply saying why, instead of hiding
        # a finished PR in Blocked. Only for a head that was already shown at In
        # Test (a card dragged out of Blocked hasn't been through In Review's
        # gates on it), that is still the PR's head now the run is over (nobody
        # pushed meanwhile; an unreadable head counts as moved), and a worktree
        # holding nothing the PR lacks. Anything else parks in Blocked as
        # action=blocked does.
        DECLINE_SHOWN_SHA=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$ISSUE_NUM" \
          --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.intestCommentSha // ""' 2>/dev/null || echo "")
        DECLINE_NOW_SHA=""
        if [[ "$IS_REVISION" -eq 1 && "$PRE_HEAD_KNOWN" -eq 1 && -n "$PRE_HEAD_OID" ]]; then
          DECLINE_NOW_SHA=$(pr_head_oid "$(echo "$PRIOR_PR" | jq -r '.number')")
        fi
        if [[ "$IS_REVISION" -eq 1 && "$PRE_HEAD_KNOWN" -eq 1 && -n "$PRE_HEAD_OID" \
              && "$DECLINE_SHOWN_SHA" == "$PRE_HEAD_OID" && "$DECLINE_NOW_SHA" == "$PRE_HEAD_OID" ]] \
           && worktree_untouched "$WT_PATH" "$PRE_HEAD_OID"; then
          revision_return_to_test "$ISSUE_NUM" "$ITEM_ID" "$PRE_HEAD_OID" "$ITEM_LABELS" \
            "$(echo "$PRIOR_PR" | jq -r '.number // ""' 2>/dev/null || echo "")" \
            "$REPLY_MARKERS" "$FEEDBACK_MARK" declined
        else
          implement_park_blocked "$ITEM_ID" "$ISSUE_NUM" "$SLOT" \
            "implementer declined, but the PR head wasn't the one shown at In Test or the worktree changed"
        fi
        ;;
      *)
        log "WARNING: unrecognised action '$ACTION' from claude for #$ISSUE_NUM; keeping slot for retry"
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        ;;
    esac
}

# ── Detached implement runs (ADR-0085) ──────────────────────────────────────
# With FACTORY_IMPLEMENT_DETACHED=1 the loop body below does everything it
# always did (slot, worktree, install, resume decision, the claude input), then
# hands the claude call to implement_lane_start instead of running it, and goes
# on to the next card. A later tick's implement_lane_collect hands the finished
# run to implement_handle_result, with the loop body's globals restored from the
# run's meta.json. Only the tick writes the state file, git and GitHub: the
# detached supervisor runs claude and writes its own run dir, nothing else.

# implement_lane_ctx <claude-start-iso> — the handler's input globals for this
# run, as the JSON object implement-lane.mjs keeps in meta.json's `ctx`. All
# strings, restored byte for byte. COMMENTS_JSON isn't kept (the collector
# fetches the comments afresh), and of BUNDLE only .migrations, the one part
# the handler reads.
implement_lane_ctx() {
  local migrations
  migrations=$(jq -c '.migrations // null' <<<"$BUNDLE" 2>/dev/null) || migrations="null"
  [[ -n "$migrations" ]] || migrations="null"
  jq -n \
    --arg itemId "$ITEM_ID" --arg itemLabels "$ITEM_LABELS" --arg slot "$SLOT" --arg wtPath "$WT_PATH" \
    --arg claudeStartIso "$1" --arg implStartEpoch "$IMPL_START_EPOCH" \
    --arg implResumed "$IMPL_RESUMED" --arg implSessionId "$IMPL_SESSION_ID" \
    --arg implTaskKey "$IMPL_TASK_KEY" --arg implFeedbackDigest "$IMPL_FEEDBACK_DIGEST" \
    --arg preHeadOid "$PRE_HEAD_OID" --arg preHeadKnown "$PRE_HEAD_KNOWN" \
    --arg chainPreHeadOid "$CHAIN_PRE_HEAD_OID" --arg chainPreHeadKnown "$CHAIN_PRE_HEAD_KNOWN" \
    --arg priorPr "$PRIOR_PR" --arg bundleMigrations "$migrations" \
    --arg affected "$AFFECTED" --arg parityOverride "$PARITY_OVERRIDE" \
    --arg isRevision "$IS_REVISION" --arg feedbackConsumedAt "$FEEDBACK_CONSUMED_AT" \
    --arg replyMarkers "$REPLY_MARKERS" \
    '{itemId: $itemId, itemLabels: $itemLabels, slot: $slot, wtPath: $wtPath,
      claudeStartIso: $claudeStartIso, implStartEpoch: $implStartEpoch,
      implResumed: $implResumed, implSessionId: $implSessionId,
      implTaskKey: $implTaskKey, implFeedbackDigest: $implFeedbackDigest,
      preHeadOid: $preHeadOid, preHeadKnown: $preHeadKnown,
      chainPreHeadOid: $chainPreHeadOid, chainPreHeadKnown: $chainPreHeadKnown,
      priorPr: $priorPr, bundleMigrations: $bundleMigrations,
      affected: $affected, parityOverride: $parityOverride,
      isRevision: $isRevision, feedbackConsumedAt: $feedbackConsumedAt,
      replyMarkers: $replyMarkers}'
}

# implement_lane_ctx_get <meta.json> <key> <default> — one ctx value, or
# <default> when the key is missing.
implement_lane_ctx_get() {
  jq -r --arg k "$2" --arg d "$3" '(.ctx[$k] // $d) | if type == "string" then . else tojson end' "$1" 2>/dev/null \
    || printf '%s' "$3"
}

# implement_lane_restore <meta.json> <issue> <ledger slot> <ledger worktree> —
# set implement_handle_result's input globals from the run's ctx. Anything
# missing or malformed gets the value that makes the handler do least: a PR
# head that was never read (PRE_HEAD_KNOWN=0) can't advance the card.
implement_lane_restore() {
  local meta="$1"
  ISSUE_NUM="$2"
  ITEM_ID=$(implement_lane_ctx_get "$meta" itemId "")
  ITEM_LABELS=$(implement_lane_ctx_get "$meta" itemLabels "")
  SLOT=$(implement_lane_ctx_get "$meta" slot "$3")
  [[ "$SLOT" =~ ^[0-9]+$ ]] || SLOT="$3"
  WT_PATH=$(implement_lane_ctx_get "$meta" wtPath "$4")
  [[ -n "$WT_PATH" ]] || WT_PATH="$4"
  CLAUDE_START_ISO=$(implement_lane_ctx_get "$meta" claudeStartIso "")
  IMPL_START_EPOCH=$(implement_lane_ctx_get "$meta" implStartEpoch "0")
  [[ "$IMPL_START_EPOCH" =~ ^[0-9]+$ ]] || IMPL_START_EPOCH=0
  IMPL_RESUMED=$(implement_lane_ctx_get "$meta" implResumed "0")
  [[ "$IMPL_RESUMED" == "1" ]] || IMPL_RESUMED=0
  IMPL_SESSION_ID=$(implement_lane_ctx_get "$meta" implSessionId "")
  IMPL_TASK_KEY=$(implement_lane_ctx_get "$meta" implTaskKey "")
  IMPL_FEEDBACK_DIGEST=$(implement_lane_ctx_get "$meta" implFeedbackDigest "")
  PRE_HEAD_OID=$(implement_lane_ctx_get "$meta" preHeadOid "")
  PRE_HEAD_KNOWN=$(implement_lane_ctx_get "$meta" preHeadKnown "0")
  [[ "$PRE_HEAD_KNOWN" == "1" ]] || PRE_HEAD_KNOWN=0
  CHAIN_PRE_HEAD_OID=$(implement_lane_ctx_get "$meta" chainPreHeadOid "")
  CHAIN_PRE_HEAD_KNOWN=$(implement_lane_ctx_get "$meta" chainPreHeadKnown "0")
  [[ "$CHAIN_PRE_HEAD_KNOWN" == "1" ]] || CHAIN_PRE_HEAD_KNOWN=0
  PRIOR_PR=$(implement_lane_ctx_get "$meta" priorPr "null")
  [[ -n "$PRIOR_PR" ]] || PRIOR_PR="null"
  BUNDLE=$(jq -nc --argjson m "$(implement_lane_ctx_get "$meta" bundleMigrations "null")" '{migrations: $m}' 2>/dev/null) \
    || BUNDLE='{}'
  AFFECTED=$(implement_lane_ctx_get "$meta" affected "")
  PARITY_OVERRIDE=$(implement_lane_ctx_get "$meta" parityOverride "")
  IS_REVISION=$(implement_lane_ctx_get "$meta" isRevision "0")
  [[ "$IS_REVISION" == "1" ]] || IS_REVISION=0
  FEEDBACK_CONSUMED_AT=$(implement_lane_ctx_get "$meta" feedbackConsumedAt "")
  REPLY_MARKERS=$(implement_lane_ctx_get "$meta" replyMarkers "[]")
  [[ -n "$REPLY_MARKERS" ]] || REPLY_MARKERS="[]"
}

# implement_lane_precheck <issue> — exit 0 when a detached run may start now:
# fewer than FACTORY_IMPLEMENT_MAX_RUNNING in the ledger and no memory
# pressure. Checked before the worktree and the install, so a card that can't
# start doesn't pay for them. implement-lane.mjs start checks the count again.
implement_lane_precheck() {
  local issue="$1" out reason
  if ! out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" precheck --max-running "$FACTORY_IMPLEMENT_MAX_RUNNING" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    log "WARNING: #$issue: the detached implement precheck failed; deferring to a later tick"
    return 1
  fi
  [[ "$(jq -r '.ok == true' <<<"$out" 2>/dev/null || echo false)" == "true" ]] && return 0
  reason=$(jq -r '.reason // "unknown"' <<<"$out" 2>/dev/null || echo unknown)
  log "Issue #$issue: not starting a detached implement run now ($reason; max $FACTORY_IMPLEMENT_MAX_RUNNING); deferring to a later tick"
  return 1
}

# implement_effort <is_revision> — the effort for this --implement run:
# FACTORY_REVISION_EFFORT for a revision run (1: the card already has a
# factory PR, open or closed, and new owner feedback since lastFeedbackAt),
# FACTORY_EFFORT otherwise (ADR-0101). A resume never crosses between the two
# kinds: the resume task key includes the revision comments
# (implement-resume.mjs). It does take the knob's current value, so a knob
# changed between a run and its resume starts the resume at the new effort;
# the run-time facts' `effort` tells the agent which.
implement_effort() {
  if [[ "${1:-0}" == "1" ]]; then
    printf '%s\n' "${FACTORY_REVISION_EFFORT:-xhigh}"
  else
    printf '%s\n' "${FACTORY_EFFORT:-ultracode}"
  fi
}

# implement_lane_start — start this card's claude call detached, with the
# claude input and the flags the synchronous call would use (implement-lane.mjs
# buildImplementArgv; a test pins the two together). The slot passes to the
# supervisor's pid. A start that is refused (capacity, a race) spends no
# attempt; one that fails with an error spends it. Either way the slot and
# worktree stay for the next tick, and a resume that couldn't start is
# recorded again.
implement_lane_start() {
  local start_iso input spec ctx mode out run_id pid deadline reason lock_error
  start_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  mode="fresh"
  [[ "$IMPL_SESSION_FLAG" == "--resume" ]] && mode="resume"
  input=$(mktemp -t factory-impl-input.XXXXXX)
  spec=$(mktemp -t factory-impl-spec.XXXXXX)
  printf '%s' "$CLAUDE_INPUT" >"$input"
  out=""
  if ctx=$(implement_lane_ctx "$start_iso" 2>>"$LOG_FILE") \
     && jq -n --arg issue "$ISSUE_NUM" --arg slot "$SLOT" --arg worktree "$WT_PATH" --arg inputFile "$input" \
          --arg effort "${IMPL_EFFORT:-${FACTORY_EFFORT:-ultracode}}" --arg model "${FACTORY_MODEL:-opus[1m]}" \
          --arg mode "$mode" --arg sessionId "$IMPL_SESSION_ID" \
          --arg timeoutSec "$IMPLEMENT_TIMEOUT_SEC" --arg termGraceSec "$FACTORY_IMPLEMENT_TERM_GRACE_SEC" \
          --arg killGraceSec "$FACTORY_IMPLEMENT_KILL_GRACE_SEC" --arg maxRunning "$FACTORY_IMPLEMENT_MAX_RUNNING" \
          --argjson ctx "$ctx" \
          '{issue: $issue, slot: ($slot | tonumber), worktree: $worktree, inputFile: $inputFile,
            effort: $effort, model: $model, mode: $mode, sessionId: $sessionId, timeoutSec: $timeoutSec,
            termGraceSec: $termGraceSec, killGraceSec: $killGraceSec, maxRunning: $maxRunning,
            ctx: $ctx}' >"$spec" 2>>"$LOG_FILE"; then
    out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" start --spec-file "$spec" --run-root "$IMPLEMENT_RUN_ROOT" \
      --repo-root "$REPO_ROOT" --state-file "$STATE_FILE" 2>>"$LOG_FILE") || out=""
  fi
  rm -f "$input" "$spec"
  if [[ "$(jq -r '.started == true' <<<"$out" 2>/dev/null || echo false)" == "true" ]]; then
    run_id=$(jq -r '.runId // ""' <<<"$out")
    pid=$(jq -r '.pid // ""' <<<"$out")
    deadline=$(jq -r '.deadlineAt // ""' <<<"$out")
    log "Issue #$ISSUE_NUM: started detached implement run $run_id (pid $pid, slot $SLOT, cap ${IMPLEMENT_TIMEOUT_SEC}s until $deadline, effort=${IMPL_EFFORT:-${FACTORY_EFFORT:-ultracode}}, model=${FACTORY_MODEL:-opus[1m]}, $IMPL_SESSION_FLAG $IMPL_SESSION_ID); a later tick collects it"
    lock_error=$(jq -r '.lockError // ""' <<<"$out")
    [[ -z "$lock_error" ]] || log "WARNING: #$ISSUE_NUM: couldn't git-worktree-lock $WT_PATH ($lock_error); the run goes on"
    return 0
  fi
  reason=$(jq -r '[.reason, .error] | map(select(. != null)) | join(": ")' <<<"$out" 2>/dev/null || echo "")
  # A refusal (no room, the card already running, the slot or factory state
  # changed under it) spends nothing. An error (the supervisor didn't spawn,
  # the run dir couldn't be written, no answer at all) spends the attempt:
  # it would otherwise repeat every tick, install included, and never reach
  # Blocked.
  case "$(jq -r '.reason // ""' <<<"$out" 2>/dev/null || echo "")" in
    max-running|running|slot-not-held|factory-paused|abandoned)
      log "Issue #$ISSUE_NUM: the detached implement run didn't start (${reason}); no attempt spent, keeping slot $SLOT + worktree for a later tick" ;;
    *)
      log "WARNING: #$ISSUE_NUM: the detached implement run failed to start (${reason:-no answer}); spending the attempt, keeping slot $SLOT + worktree"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true ;;
  esac
  # The start cleared the resume record; a resume that never ran keeps it.
  if [[ "$IMPL_RESUMED" -eq 1 ]]; then
    implement_mark_resumable "$ISSUE_NUM" "$WT_PATH" "$IMPL_SESSION_ID" "$IMPL_TASK_KEY" \
      "$CHAIN_PRE_HEAD_OID" "$CHAIN_PRE_HEAD_KNOWN" "detached start failed" "$IMPL_FEEDBACK_DIGEST"
  fi
  return 1
}

# implement_lane_card_check <issue> — where an ended run's card stands now,
# re-read before its result is acted on: the tick that collects can come long
# after the one that started it. Prints "ok" (open, in In Progress, In Review
# or Testing, no factory-pause, driver:interactive or release-train), "paused" (one is set), "left" (closed,
# or in any other column) or "unknown" (the issue or its column can't be read).
implement_lane_card_check() {
  local view
  if ! view=$(gh issue view "$1" --repo JakubAnderwald/drafto --json state,labels,projectItems 2>>"$LOG_FILE"); then
    echo unknown
    return 0
  fi
  jq -r '
    if ((.labels // []) | map(.name) | (index("factory-pause") != null or index("driver:interactive") != null or index("release-train") != null)) then "paused"
    elif (.state // "") != "OPEN" then "left"
    else ([(.projectItems // [])[] | select(.title == "Drafto Factory")] | .[0].status.name // "") as $col
      | if $col == "" then "unknown"
        elif ($col == "In Progress" or $col == "In Review" or $col == "Testing") then "ok"
        else "left" end
    end' <<<"$view" 2>/dev/null || echo unknown
}

# implement_lane_collect — at the top of every --implement tick, before the
# board query and whatever FACTORY_IMPLEMENT_DETACHED says: hand every detached
# run that has ended to implement_handle_result, stop the ones that overran,
# and set IMPLEMENT_LIVE_ISSUES (still running) and IMPLEMENT_COLLECTED_ISSUES
# (collected now), which the loop skips this tick. Returns 1 when the runs
# can't be read; the caller then skips the tick.
implement_lane_collect() {
  local out count idx
  IMPLEMENT_LIVE_ISSUES=" "
  IMPLEMENT_COLLECTED_ISSUES=" "
  IMPLEMENT_LIVE_KNOWN=1
  node "$SCRIPT_DIR/lib/implement-lane.mjs" housekeeping --run-root "$IMPLEMENT_RUN_ROOT" \
    --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  if ! out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" status --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
    IMPLEMENT_LIVE_KNOWN=0
    return 1
  fi
  count=$(jq '.runs | length' <<<"$out" 2>/dev/null || echo "")
  if ! [[ "$count" =~ ^[0-9]+$ ]]; then
    IMPLEMENT_LIVE_KNOWN=0
    return 1
  fi
  for ((idx=0; idx<count; idx++)); do
    implement_lane_collect_one "$(jq -c ".runs[$idx]" <<<"$out")"
  done
  return 0
}

# implement_lane_finish <issue> <run id> <outcome> <pid|none> — drop a run
# from the ledger without the handler (implement-lane.mjs finish). Exit 0
# only on ok:true; a refusal (still alive, a leftover still running, another
# run or pid in the ledger, ps failing) is logged and exits 1.
implement_lane_finish() {
  local out
  out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" finish --issue "$1" --run-id "$2" --outcome "$3" --pid "$4" \
    --repo-root "$REPO_ROOT" --state-file "$STATE_FILE" 2>>"$LOG_FILE") || out=""
  [[ "$(jq -r '.ok == true' <<<"$out" 2>/dev/null || echo false)" == "true" ]] && return 0
  log "WARNING: #$1: couldn't drop detached implement run $2 ($(jq -r '.reason // "no answer"' <<<"$out" 2>/dev/null || echo "no answer")); keeping it for the next tick"
  return 1
}

# implement_lane_collect_one <status run JSON> — one ledger run (see
# implement_lane_collect). A run that ended goes: comments fetched afresh,
# stdout into a temp file, stderr into the log, then `finish` (the ledger drops
# it, the worktree is unlocked) BEFORE the handler, so a tick that dies in the
# handler can't hand the same run over twice. A run that was interrupted
# before its deadline (a reboot, a SIGTERM from outside) isn't the card's
# failure: it is recorded as resumable and spends no attempt, unless it was
# itself a resume (bounded: then the attempt is spent).
implement_lane_collect_one() {
  local run="$1" issue run_id run_pid state run_dir alive meta stop_out interrupted why ended_at ended_epoch fin
  issue=$(jq -r '.issue // ""' <<<"$run")
  run_id=$(jq -r '.runId // ""' <<<"$run")
  state=$(jq -r '.state // ""' <<<"$run")
  alive=$(jq -r '.alive == true' <<<"$run")
  [[ "$issue" =~ ^[0-9]+$ ]] || return 0
  case "$state" in
    unverified)
      # The supervisor couldn't inspect what the run left behind (ps failed
      # while it ran): held until a person has looked (runbook, "Detached
      # implement runs"). Fail closed: no collect, no new start, lock kept.
      log "WARNING: #$issue: detached implement run $run_id ended with its cleanup unverified (leftover.json); the card stays held until it is checked by hand"
      IMPLEMENT_LIVE_ISSUES+="$issue "
      return 0 ;;
    starting|running)
      IMPLEMENT_LIVE_ISSUES+="$issue "
      log "Issue #$issue: detached implement run $run_id is $state (pid $(jq -r '.pid // "none"' <<<"$run"), deadline $(jq -r '.deadlineAt // "none"' <<<"$run"))"
      return 0 ;;
    draining|overdue|unattached|unreadable|rollback)
      if [[ "$alive" == "true" ]]; then
        log "Issue #$issue: detached implement run $run_id is $state; stopping it"
        if ! stop_out=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" kill --issue "$issue" \
            --repo-root "$REPO_ROOT" --state-file "$STATE_FILE" 2>>"$LOG_FILE") \
           || [[ "$(jq -r '.state // ""' <<<"$stop_out" 2>/dev/null)" != "gone" ]]; then
          log "WARNING: #$issue: detached implement run $run_id is still alive after SIGKILL (or ps failed); leaving it for the next tick"
          IMPLEMENT_LIVE_ISSUES+="$issue "
          return 0
        fi
        if ! run=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" status --issue "$issue" --state-file "$STATE_FILE" 2>>"$LOG_FILE" \
            | jq -ce '.runs[0]' 2>>"$LOG_FILE"); then
          IMPLEMENT_LIVE_ISSUES+="$issue "
          return 0
        fi
        state=$(jq -r '.state // ""' <<<"$run")
      fi
      ;;
  esac
  # The pid every finish below must still find: an attach since this status
  # (another tick's start) makes the finish refuse.
  run_pid=$(jq -r '.pid // "none"' <<<"$run")
  case "$state" in
    done|lost) ;;
    unattached|unreadable|rollback)
      # No result to trust: never attached (the tick died mid-start), or a
      # start's rollback that couldn't confirm its supervisor gone (no attempt
      # for either: the factory's failure), or run files this code can't read
      # (another formatVersion, or corrupt). That one spends the attempt, so a
      # card whose every run ends that way still reaches Blocked.
      log "WARNING: #$issue: detached implement run $run_id is $state ($(jq -r '.problem // (if .rollbackPending then "a start rolled back" else "never attached" end)' <<<"$run")); dropping it unread"
      # Charged only once the run is really dropped: a refused finish (it is
      # alive after all, a leftover the supervisor recorded is, or the ledger
      # moved) keeps the card held and charges nothing this tick.
      if ! implement_lane_finish "$issue" "$run_id" "$state" "$run_pid"; then
        IMPLEMENT_LIVE_ISSUES+="$issue "
        return 0
      fi
      if [[ "$state" == "unreadable" ]]; then
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$issue" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      fi
      IMPLEMENT_COLLECTED_ISSUES+="$issue "
      return 0 ;;
    *)
      IMPLEMENT_LIVE_ISSUES+="$issue "
      return 0 ;;
  esac

  # The card as it is now. factory-pause or driver:interactive holds the result back (the run
  # stays in the ledger, the card held) until the label goes; a card moved
  # out of the factory's columns, or closed, gets its run dropped unread, as
  # the --watch sweep would have done.
  case "$(implement_lane_card_check "$issue")" in
    ok) ;;
    paused)
      log "Issue #$issue: factory-pause or driver:interactive is set; leaving its ended detached implement run $run_id uncollected"
      IMPLEMENT_LIVE_ISSUES+="$issue "
      return 0 ;;
    left)
      log "Issue #$issue: the card left In Progress/In Review/Testing (or closed) since its detached implement run $run_id started; dropping the run unread"
      if implement_lane_finish "$issue" "$run_id" stopped "$run_pid"; then
        IMPLEMENT_COLLECTED_ISSUES+="$issue "
      else
        IMPLEMENT_LIVE_ISSUES+="$issue "
      fi
      return 0 ;;
    *)
      log "WARNING: #$issue: couldn't read the card; collecting its detached implement run $run_id next tick"
      IMPLEMENT_LIVE_ISSUES+="$issue "
      return 0 ;;
  esac
  run_dir=$(jq -r '.runDir // ""' <<<"$run")
  meta="$run_dir/meta.json"
  implement_lane_restore "$meta" "$issue" "$(jq -r '.slot // ""' <<<"$run")" "$(jq -r '.worktree // ""' <<<"$run")"
  if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
    log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM; collecting its detached implement run $run_id next tick"
    IMPLEMENT_LIVE_ISSUES+="$issue "
    return 0
  fi
  interrupted=$(jq -r '.collect.interrupted == true' <<<"$run")
  why=$(jq -r '.collect.why // ""' <<<"$run")
  EXIT_CODE=$(jq -r '.collect.exitCode // 1' <<<"$run")
  [[ "$EXIT_CODE" =~ ^[0-9]+$ ]] || EXIT_CODE=1
  ended_at=$(jq -r '.collect.endedAt // ""' <<<"$run")
  ended_epoch=$(jq -r '.collect.endedEpoch // ""' <<<"$run")
  CLAUDE_OUTPUT_FILE=$(mktemp -t factory-agent-out.XXXXXX)
  cat "$run_dir/stdout.txt" >"$CLAUDE_OUTPUT_FILE" 2>/dev/null || true
  if [[ -s "$run_dir/stderr.txt" ]]; then
    log "Issue #$ISSUE_NUM: detached implement run $run_id stderr follows"
    cat "$run_dir/stderr.txt" >>"$LOG_FILE" 2>/dev/null || true
  fi
  if ! fin=$(node "$SCRIPT_DIR/lib/implement-lane.mjs" finish --issue "$ISSUE_NUM" --run-id "$run_id" \
      --outcome collected --pid "$run_pid" --repo-root "$REPO_ROOT" --state-file "$STATE_FILE" 2>>"$LOG_FILE") \
     || [[ "$(jq -r '.ok == true' <<<"$fin" 2>/dev/null || echo false)" != "true" ]]; then
    log "WARNING: #$ISSUE_NUM: couldn't finish detached implement run $run_id (${fin:-no answer}); not collecting it this tick"
    rm -f "$CLAUDE_OUTPUT_FILE"
    IMPLEMENT_LIVE_ISSUES+="$issue "
    return 0
  fi
  IMPLEMENT_COLLECTED_ISSUES+="$issue "
  if [[ "$interrupted" == "true" ]]; then
    log "Issue #$ISSUE_NUM: detached implement run $run_id was interrupted before its deadline ($why); keeping slot $SLOT for retry"
    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
    rm -f "$CLAUDE_OUTPUT_FILE"
    implement_mark_resumable "$ISSUE_NUM" "$WT_PATH" "$IMPL_SESSION_ID" "$IMPL_TASK_KEY" \
      "$CHAIN_PRE_HEAD_OID" "$CHAIN_PRE_HEAD_KNOWN" "interrupted" "$IMPL_FEEDBACK_DIGEST"
    if [[ "$IMPL_RESUMED" -eq 1 ]]; then
      log "Issue #$ISSUE_NUM: it was already a resume; spending the attempt so repeated interruptions reach Blocked"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    fi
    return 0
  fi
  log "Issue #$ISSUE_NUM: collecting detached implement run $run_id (exit $EXIT_CODE, $why, ended ${ended_at:-unknown})"
  SESSION_LIMIT_NOW="$ended_at"
  IMPL_END_ISO="$ended_at"
  IMPL_END_EPOCH="$ended_epoch"
  [[ "$IMPL_END_EPOCH" =~ ^[0-9]+$ ]] || IMPL_END_EPOCH=""
  implement_handle_result
  SESSION_LIMIT_NOW=""
  IMPL_END_ISO=""
  IMPL_END_EPOCH=""
  return 0
}

# Phase A: post a one-time stub comment per In Progress card (observation
# mode). Phase B+: the real engine — slot → worktree → Claude → PR → parity
# post-check → In Review, with the slot + worktree persisting for --watch.
if [[ "$MODE_IMPLEMENT" -eq 1 ]]; then
  # Detached runs first (ADR-0085), before the board query and whatever
  # FACTORY_IMPLEMENT_DETACHED says: collect the ones that ended, and learn
  # which cards one still holds. If that can't be read, no card is safe to
  # start, so the tick ends here.
  if [[ "$DRY_RUN" -eq 1 ]]; then
    IMPLEMENT_LIVE_KNOWN=1
    implement_lane_held_issues || true
  else
    implement_lane_collect || true
  fi
  if [[ "$IMPLEMENT_LIVE_KNOWN" -ne 1 ]]; then
    log "WARNING: couldn't read the detached implement runs (implement-lane.mjs status); skipping this --implement tick"
    log "=== factory-agent --implement completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi
  if ! INPROG_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "In Progress" 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items In Progress failed (transient?); skipping this --implement tick"
    exit 0
  fi
  INPROG_COUNT=$(echo "$INPROG_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$INPROG_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric INPROG_COUNT='$INPROG_COUNT'"
    exit 1
  fi
  log "--implement (phase=$PHASE): $INPROG_COUNT In Progress item(s)"
  if [[ "$INPROG_COUNT" -eq 0 ]]; then
    log "=== factory-agent --implement completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi

  # Phase B+ needs the implementer prompt + the claude / pnpm / git toolchain.
  PROMPT_TEXT=""
  if [[ "$PHASE" != "A" ]]; then
    PROMPT_FILE="$SCRIPT_DIR/factory-prompt.md"
    if [[ "$DRY_RUN" -eq 0 && ! -f "$PROMPT_FILE" ]]; then
      log "ERROR: prompt file missing: $PROMPT_FILE"; exit 1
    fi
    if [[ "$DRY_RUN" -eq 0 ]]; then
      for required in claude pnpm git; do
        if ! command -v "$required" >/dev/null 2>&1; then
          log "ERROR: --implement (Phase B+) requires '$required' on PATH"; exit 1
        fi
      done
      PROMPT_TEXT=$(cat "$PROMPT_FILE")
    fi
  fi
  # A resumed session (ADR-0084) gets this short note instead of the prompt and
  # bundle it already holds. Missing → resuming is off for this tick.
  RESUME_PROMPT_TEXT=""
  if [[ "$PHASE" != "A" && "$DRY_RUN" -eq 0 ]]; then
    RESUME_PROMPT_TEXT=$(cat "$SCRIPT_DIR/factory-implement-resume-prompt.md" 2>/dev/null || echo "")
    if [[ -z "$RESUME_PROMPT_TEXT" && "$FACTORY_IMPLEMENT_RESUME" == "1" ]]; then
      log "WARNING: factory-implement-resume-prompt.md is missing or empty; not resuming sessions this tick"
      FACTORY_IMPLEMENT_RESUME=0
    fi
  fi

  # Cards coming back with an open PR (revisions from In Test, retries) before
  # fresh ones, so a freed slot finishes work before it starts more (ADR-0070).
  # One card, or Phase A (no slots), has nothing to order.
  if [[ "$INPROG_COUNT" -gt 1 && "$PHASE" != "A" ]]; then
    INPROG_JSON=$(implement_queue_order "$INPROG_JSON")
  fi

  for ((IDX=0; IDX<INPROG_COUNT; IDX++)); do
    ITEM=$(echo "$INPROG_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')
    if CARD_OPT_OUT=$(card_opted_out "$ITEM_LABELS"); then
      log "Issue #$ISSUE_NUM: skipping ($CARD_OPT_OUT)"
      continue
    fi

    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"
      continue
    fi

    # ── Phase A: one-time stub comment ──
    if [[ "$PHASE" == "A" ]]; then
      if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
        log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM; skipping"
        continue
      fi
      if issue_already_impl_stubbed "$COMMENTS_JSON"; then continue; fi
      log "Issue #$ISSUE_NUM: posting Phase A implement-stub comment"
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would post implement-stub comment on #$ISSUE_NUM"; continue
      fi
      if ! gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Phase A: implementation skipped.**

The Drafto factory is running in observation mode (Phase A — plan-only). \
Your approved plan was recorded, but no code will be written until the \
factory is promoted to Phase B.

See \`docs/operations/factory-runbook.md\` for phase-promotion criteria.

<!-- drafto-factory-impl-phase-a -->" >>"$LOG_FILE" 2>&1; then
        log "WARNING: gh issue comment failed for #$ISSUE_NUM"; continue
      fi
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field \
        "$ISSUE_NUM" lastImplementAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      continue
    fi

    # ── Phase B+: real implementation ──
    # A card a detached implement run still holds, or whose run was collected
    # this tick, waits for the next tick (ADR-0085). First, before the retry
    # budget, disk and plan checks, and whatever FACTORY_IMPLEMENT_DETACHED says.
    if implement_lane_holds "$ISSUE_NUM"; then
      log "Issue #$ISSUE_NUM: its detached implement run is still going; skipping this tick"
      continue
    fi
    if [[ "$IMPLEMENT_COLLECTED_ISSUES" == *" $ISSUE_NUM "* ]]; then
      log "Issue #$ISSUE_NUM: its detached implement run was collected this tick; the next attempt waits for the next tick"
      continue
    fi
    log "Issue #$ISSUE_NUM: implementing (phase=$PHASE)"

    # Retry budget — park over-budget cards in Blocked for a human.
    ATTEMPTS=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-attempts "$ISSUE_NUM" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "0")
    [[ "$ATTEMPTS" =~ ^[0-9]+$ ]] || ATTEMPTS=0
    if [[ "$ATTEMPTS" -ge "$FACTORY_MAX_ATTEMPTS" ]]; then
      log "Issue #$ISSUE_NUM: retry budget exhausted ($ATTEMPTS); advancing to Blocked"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Implementation retry budget exhausted ($ATTEMPTS attempts).**

Each attempt to implement the approved plan failed. Investigate via \
\`logs/factory/factory-agent-implement-*.log\` on the Mac mini, then run \
\`node scripts/lib/state-cli.mjs factory:reset-attempts $ISSUE_NUM\` and drag \
the card back to **In Progress** to retry.

<!-- drafto-factory-retry-exhausted -->" >>"$LOG_FILE" 2>&1 || true
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        # A slot retained from an earlier tick would otherwise survive into
        # status:blocked, and the next --watch sweep would tear down a worktree
        # whose PR is still open. Release it here instead.
        release_slot_and_worktree "$ISSUE_NUM"
      fi
      continue
    fi

    # Detached runs (ADR-0085): room for one more, before the worktree and
    # the install are paid for.
    if [[ "$FACTORY_IMPLEMENT_DETACHED" == "1" && "$DRY_RUN" -eq 0 ]] \
       && ! implement_lane_precheck "$ISSUE_NUM"; then
      continue
    fi

    if ! ISSUE_RECORD=$(fetch_issue_record "$ISSUE_NUM"); then
      log "ERROR: fetch_issue_record failed for #$ISSUE_NUM"; continue
    fi
    if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
      log "ERROR: fetch_issue_comments failed for #$ISSUE_NUM"; continue
    fi

    # Free-disk guard — don't start disk-heavy implementation we can't finish.
    # The clonefile seed adds ~0 bytes, but the build/test phase needs headroom;
    # on a near-full disk, park the card in Blocked with a comment rather than
    # fail mid-build (#451). Recover by reclaiming space and dragging the card
    # back to In Progress.
    FREE_GB=$(free_disk_gb)
    if [[ "$FREE_GB" =~ ^[0-9]+$ ]] && [[ "$FREE_GB" -lt "$FACTORY_MIN_FREE_DISK_GB" ]]; then
      log "Issue #$ISSUE_NUM: only ${FREE_GB}GB free (< ${FACTORY_MIN_FREE_DISK_GB}GB threshold); advancing to Blocked"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        if ! echo "$COMMENTS_JSON" | jq -e 'any(.[]?; (.body // "") | contains("drafto-factory-disk-low"))' >/dev/null 2>&1; then
          gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
            --body "🏭 **Paused — low disk on the build machine.**

Only ${FREE_GB} GB free on the Mac mini's internal disk or the factory's build volume (need ≥ ${FACTORY_MIN_FREE_DISK_GB} GB). \
Reclaim space on the Mac mini, then drag this card back to **In Progress** to retry.

<!-- drafto-factory-disk-low -->" >>"$LOG_FILE" 2>&1 || true
        fi
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        release_slot_and_worktree "$ISSUE_NUM"
      fi
      continue
    fi

    # The approved plan must be present — In Progress means a human (or an
    # allowlisted reporter's email) approved it. No plan → Blocked.
    PLAN_COMMENT_JSON=$(extract_plan_comment "$COMMENTS_JSON")
    if [[ -z "$PLAN_COMMENT_JSON" || "$PLAN_COMMENT_JSON" == "null" ]]; then
      log "Issue #$ISSUE_NUM: no approved plan comment; advancing to Blocked"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **No approved plan found.**

This card is In Progress but has no factory plan comment to implement from. \
Drag it back to **Ready** so the factory can plan it first.

<!-- drafto-factory-no-plan -->" >>"$LOG_FILE" 2>&1 || true
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
        release_slot_and_worktree "$ISSUE_NUM"
      fi
      continue
    fi

    # A failed lookup (gh down, pipefail) would end the whole tick under set -e,
    # and passing it on as null would read as "no PR". Defer the card instead.
    if ! PRIOR_PR=$(find_prior_pr "$ISSUE_NUM"); then
      log "WARNING: #$ISSUE_NUM: couldn't look up its PR; deferring the card to the next tick"
      continue
    fi
    [[ -n "$PRIOR_PR" ]] || PRIOR_PR="null"

    # Oversize hold (ADR-0103): a card that hasn't started, whose approved plan
    # is oversize and which has no oversize-approved label, goes back to Plan
    # Review before a slot or a worktree is spent on it. The labels are the
    # board item's plus the issue's own, read just above.
    if oversize_hold "$ISSUE_NUM" "$ITEM_ID" \
        "$ITEM_LABELS,$(echo "$ISSUE_RECORD" | jq -r '.labels // [] | join(",")' 2>/dev/null || true)" \
        "$PLAN_COMMENT_JSON" "$PRIOR_PR" "$COMMENTS_JSON"; then
      continue
    fi

    # Migration approval (ADR-0078), before Claude runs on a card that came back
    # with an open PR (a revision from In Test, a retry): the label covers the
    # migration SQL it was first seen with, so a push since the column that last
    # checked it can't ride on it. One view for the head and labels; the vouch
    # fetches the changed files only when the label is on and the head moved.
    # It never changes this run.
    if [[ "$(echo "$PRIOR_PR" | jq -r '.state // ""' 2>/dev/null || true)" == "OPEN" ]]; then
      PRIOR_PR_NUM=$(echo "$PRIOR_PR" | jq -r '.number')
      migration_approval_vouch_view "$ISSUE_NUM" "$PRIOR_PR_NUM" \
        "$(gh pr view "$PRIOR_PR_NUM" --repo JakubAnderwald/drafto --json state,headRefOid,labels 2>>"$LOG_FILE" || true)" || true
    fi

    # Revision feedback: when a PR already exists, new OWNER comments since the
    # last consumed feedback are change requests from the In Test preview to
    # apply on the same branch. Fresh implementations have none — the approved
    # plan is the source of truth there.
    REVISION_COMMENTS="[]"
    IS_REVISION=0
    REPLY_MARKERS="[]"
    FEEDBACK_CONSUMED_AT=""
    if [[ "$PRIOR_PR" != "null" ]]; then
      FEEDBACK_HWM=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$ISSUE_NUM" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.lastFeedbackAt // ""' 2>/dev/null || echo "")
      REVISION_COMMENTS=$(owner_comments_since "$COMMENTS_JSON" "$FEEDBACK_HWM" "$ISSUE_NUM")
      [[ -n "$REVISION_COMMENTS" ]] || REVISION_COMMENTS="[]"
      REV_COUNT=$(echo "$REVISION_COMMENTS" | jq 'length' 2>/dev/null || echo "0")
      [[ "$REV_COUNT" =~ ^[0-9]+$ ]] || REV_COUNT=0
      if [[ "$REV_COUNT" -gt 0 ]]; then
        IS_REVISION=1
        log "Issue #$ISSUE_NUM: revision run ($REV_COUNT new feedback comment(s) on the open PR)"
        # One reply per feedback comment, keyed on that comment, so a retry of
        # the same feedback finds the replies it already posted. Approval noise
        # ("thanks", "lgtm") needs no answer.
        REPLY_MARKERS=$(reply_markers_for "$REVISION_COMMENTS" "drafto-factory-revise-reply-")
        FEEDBACK_CONSUMED_AT=$(echo "$REVISION_COMMENTS" | jq -r 'sort_by(.createdAt) | .[-1].createdAt // ""' 2>/dev/null || echo "")
      fi
    fi
    # A revision run is a small change to existing code: FACTORY_REVISION_EFFORT
    # (xhigh), not the ultracode a fresh implementation gets (ADR-0101). Both the
    # synchronous call and the detached start use it; meta.effort records it.
    IMPL_EFFORT=$(implement_effort "$IS_REVISION")

    # Acquire a slot (reuse the issue's own slot on a retry).
    # Skip to the next card, never stop the sweep: a card further down may
    # already hold a slot. A `break` here once let a slotless card higher on the
    # board stop the cards that held both slots from ever running, and the
    # whole column stalled for a day (issues #790 and #328 behind #794). Cards
    # with an open PR (revisions back from In Test, which since ADR-0070 hold no
    # slot) come first in INPROG_JSON, so they get a freed slot before new work.
    SLOT=$(slot_for_issue "$ISSUE_NUM")
    if [[ -z "$SLOT" ]]; then
      log "Issue #$ISSUE_NUM: both worktree slots busy; deferring to a later tick"
      continue
    fi

    if ! BUNDLE=$(build_implement_bundle "$ISSUE_RECORD" "$PLAN_COMMENT_JSON" "$PRIOR_PR" "$ATTEMPTS" "$REVISION_COMMENTS" "$COMMENTS_JSON" "$REPLY_MARKERS" "$(reply_dir_for "$ISSUE_NUM")"); then
      log "ERROR: build_implement_bundle failed for #$ISSUE_NUM"; continue
    fi
    AFFECTED=$(echo "$BUNDLE" | jq -r '.spec.affectedPlatforms // [] | join(",")')
    PARITY_OVERRIDE=$(echo "$BUNDLE" | jq -r '.parityOverride // ""')

    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: implement bundle for #$ISSUE_NUM (slot $SLOT; printed to stdout only)"
      echo "$BUNDLE"
      continue
    fi

    # Claim the slot, create the worktree, copy env, install deps.
    if ! slot_acquire "$SLOT" "$ISSUE_NUM" "$$"; then
      continue
    fi
    WT_ERR_FILE=$(mktemp -t factory-wt-err)
    if ! WT_JSON=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" add --issue "$ISSUE_NUM" \
        --root "$REPO_ROOT" --base origin/main --fetch 2>"$WT_ERR_FILE"); then
      WT_DIVERGED=0
      if grep -q 'has diverged from' "$WT_ERR_FILE" 2>/dev/null; then WT_DIVERGED=1; fi
      log "ERROR: worktree add failed for #$ISSUE_NUM: $(worktree_cli_error "$WT_ERR_FILE"); releasing slot $SLOT"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$SLOT" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      # A branch that diverged from the PR's (unpushed commits, such as a
      # stopped run's chore(wip) ones, plus a push to the PR) needs a human and
      # fails the same way every tick. Spend an attempt, so the retry budget
      # parks the card in Blocked instead of it looping unseen (ADR-0084).
      if [[ "$WT_DIVERGED" -eq 1 ]]; then
        log "Issue #$ISSUE_NUM: the worktree has diverged from the PR branch; spending an attempt so the card reaches Blocked if it persists"
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi
    cat "$WT_ERR_FILE" >>"$LOG_FILE" 2>/dev/null || true; rm -f "$WT_ERR_FILE"
    WT_PATH=$(echo "$WT_JSON" | jq -r '.path')
    log "Issue #$ISSUE_NUM: worktree $WT_PATH (branchReused=$(echo "$WT_JSON" | jq -r '.branchReused // false'), fromRemote=$(echo "$WT_JSON" | jq -r '.fromRemote // false'), base=$(echo "$WT_JSON" | jq -r '.base // ""'))"
    log_worktree_leftovers "$ISSUE_NUM" "$WT_JSON"
    copy_worktree_env "$WT_PATH"
    seed_worktree_node_modules "$WT_PATH"

    log "Issue #$ISSUE_NUM: seeding node_modules (clonefile) + reconciling deps (slot $SLOT, cap ${INSTALL_TIMEOUT_SEC}s)"
    if ! run_pnpm_install "$WT_PATH"; then
      log "ERROR: pnpm install failed/timed out for #$ISSUE_NUM; releasing slot + worktree"
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$SLOT" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      node "$SCRIPT_DIR/lib/worktree-cli.mjs" remove --issue "$ISSUE_NUM" --root "$REPO_ROOT" --force >>"$LOG_FILE" 2>&1 || true
      node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      continue
    fi

    # Record the PR head before handing over, so a claimed `implemented` can be
    # checked against what GitHub actually received. Captured after the install
    # (which takes minutes) to keep the TOCTOU window small. Empty on a fresh
    # implementation — there is no prior PR to compare against, and the
    # "no PR on head" check below already covers that case.
    # PRE_HEAD_KNOWN distinguishes "nothing to verify" from "couldn't find out".
    # Collapsing both into an empty PRE_HEAD_OID would silently skip the guard
    # on a revision run whose `gh pr view` hit a transient error — the exact
    # failure this guard exists to catch.
    PRE_HEAD_OID=""
    PRE_HEAD_KNOWN=1
    if [[ "$PRIOR_PR" != "null" ]]; then
      PRE_HEAD_OID=$(pr_head_oid "$(echo "$PRIOR_PR" | jq -r '.number')")
      if [[ -z "$PRE_HEAD_OID" ]]; then
        PRE_HEAD_KNOWN=0
        log "WARNING: #$ISSUE_NUM: could not read the PR head before this run; a success claim cannot be verified this tick"
      else
        log "Issue #$ISSUE_NUM: PR head before this run: $PRE_HEAD_OID"
      fi
    fi

    # Session resume (ADR-0084): resume the session a fresh run left at the
    # wall cap (or at action=incomplete, or at the session limit) when nothing
    # it relied on changed, and clear that record either way.
    if ! implement_resume_decide "$ISSUE_NUM" "$WT_PATH" "$WT_JSON" "$PRIOR_PR" \
        "$PLAN_COMMENT_JSON" "$REVISION_COMMENTS" "$ISSUE_RECORD" "$COMMENTS_JSON"; then
      log "ERROR: #$ISSUE_NUM: no claude session id; keeping slot $SLOT for retry"
      continue
    fi
    # Two heads from here on. PRE_HEAD_OID stays the PR head at this run's
    # start: the noop and declined checks compare the worktree and the head
    # shown at In Test with it. CHAIN_PRE_HEAD_OID is the PR head before the
    # first run of this resume chain: "did the chain push anything" is judged
    # against it, so work a stopped predecessor pushed still counts. They differ
    # only on a resumed run.
    CHAIN_PRE_HEAD_OID="$PRE_HEAD_OID"
    CHAIN_PRE_HEAD_KNOWN="$PRE_HEAD_KNOWN"
    if [[ "$IMPL_RESUMED" -eq 1 ]]; then
      CHAIN_PRE_HEAD_OID="$IMPL_RESUME_PRE_HEAD"
      CHAIN_PRE_HEAD_KNOWN=1
    fi

    # Invoke claude inside the worktree with the implementer prompt + bundle
    # (or, resuming, the short resume note), then the run-time facts: the
    # deadlines from now and what an earlier attempt left in the worktree.
    IMPL_START_EPOCH=$(date +%s)
    IMPL_FACTS=$(implement_runtime_facts "$IMPL_START_EPOCH" "$IMPL_RESUMED" "$WT_JSON" "$WT_PATH" "$IMPL_EFFORT")
    IMPL_FACTS_BLOCK=""
    if [[ -n "$IMPL_FACTS" ]]; then
      IMPL_FACTS_BLOCK=$(printf '\n## Run-time facts\n\n```json\n%s\n```\n' "$IMPL_FACTS")
    else
      log "WARNING: #$ISSUE_NUM: could not build the run-time facts; the implementer runs without its deadlines"
    fi
    if [[ "$IMPL_RESUMED" -eq 1 ]]; then
      CLAUDE_INPUT=$(printf '%s\n%s\n' "$RESUME_PROMPT_TEXT" "$IMPL_FACTS_BLOCK")
    else
      CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n%s\n' \
        "$PROMPT_TEXT" "$BUNDLE" "$IMPL_FACTS_BLOCK")
    fi
    # A resumed session keeps the replies its killed run already wrote.
    if [[ "$IMPL_RESUMED" -eq 0 ]]; then
      reset_reply_dir "$ISSUE_NUM"
    fi
    # FACTORY_IMPLEMENT_DETACHED=1: the same call, started detached; a later
    # tick collects it (ADR-0085). Off, nothing below changes.
    if [[ "$FACTORY_IMPLEMENT_DETACHED" == "1" ]]; then
      implement_lane_start || true
      continue
    fi
    log "Invoking claude for #$ISSUE_NUM (--implement, slot $SLOT, cap ${IMPLEMENT_TIMEOUT_SEC}s, effort=$IMPL_EFFORT, model=$FACTORY_MODEL)"
    CLAUDE_OUTPUT_FILE=$(mktemp -t factory-agent-out.XXXXXX)
    CLAUDE_START_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    EXIT_CODE=0
    ( cd "$WT_PATH" && CLAUDE_CALL_TIMEOUT_SEC="$IMPLEMENT_TIMEOUT_SEC" CLAUDE_CALL_KILL_GRACE_SEC="$FACTORY_IMPLEMENT_TERM_GRACE_SEC" CLAUDE_CALL_KILL_GROUP=1 \
        node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --effort "$IMPL_EFFORT" --no-chrome --strict-mcp-config \
        --model "$FACTORY_MODEL" "$IMPL_SESSION_FLAG" "$IMPL_SESSION_ID" ) >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?

    implement_handle_result
  done

  log "=== factory-agent --implement completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── --watch mode (Phase B+) ─────────────────────────────────────────────────
# Two responsibilities each tick:
#   1. Cleanup sweep — release slots + remove worktrees for any issue whose
#      board card has left the active columns — In Progress / In Review /
#      Testing — (reached In Test, merged by the operator, Blocked, Released,
#      or closed). Without this the two slots would leak. Testing stays active: a
#      card verifying there is still the factory's work (ADR-0053). In Test
#      does not (ADR-0070): a card there waits on the operator and nothing in
#      the In Test sweep uses its worktree, so holding the slot only stalled new
#      work. A revision or hand-back re-acquires a slot and recreates the
#      worktree from the PR branch.
#   2. In Review → In Test — for each open factory PR: if it conflicts with
#      main, merge main in first (ADR-0061); if CI is failing or review
#      comments are unresolved, resume the worktree and invoke Claude
#      (factory-watch-prompt) to push one fix; once CI is green AND a Vercel
#      preview is reachable, advance the card to In Test and post the URL.
# PHASE is guaranteed != "A" here (Phase A --watch no-op'd at the gate above).
if [[ "$MODE_WATCH" -eq 1 ]]; then
  # Clear the last tick's browser candidates before anything else, so a
  # --watch that exits anywhere (a failed query, a session-limit pause) can
  # never leave --browser a stale list. Only browser_write_candidates refills it.
  [[ "$DRY_RUN" -eq 1 ]] || : >"$BROWSER_CANDIDATES_FILE" 2>/dev/null || true
  WATCH_PROMPT_FILE="$SCRIPT_DIR/factory-watch-prompt.md"
  # Re-assert the In Test scenario prompt path for this mode. (It also has a
  # top-level default, so intest_handoff can never trip `set -u` on it.)
  INTEST_PROMPT_FILE="${INTEST_PROMPT_FILE:-$SCRIPT_DIR/factory-intest-prompt.md}"
  if [[ "$DRY_RUN" -eq 0 && ! -f "$WATCH_PROMPT_FILE" ]]; then
    log "ERROR: prompt file missing: $WATCH_PROMPT_FILE"; exit 1
  fi
  if [[ "$DRY_RUN" -eq 0 ]]; then
    for required in claude pnpm git; do
      if ! command -v "$required" >/dev/null 2>&1; then
        log "ERROR: --watch (Phase B+) requires '$required' on PATH"; exit 1
      fi
    done
  fi

  # ── 1. Cleanup sweep ──
  # A slot stays with an OPEN issue whose card is in In Progress, In Review or
  # Testing on the factory board. The board column, not the status:* label,
  # because the operator moves cards by dragging, and only the factory's own
  # moves rewrite the label: a plan approved out of Plan Review still says
  # status:plan-review in In Progress, and a card dragged into In Test keeps its
  # old active label. The column comes with the issue view (projectItems). If
  # it can't be read, only a closed issue's slot is freed this tick.
  SLOTS_JSON=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-status \
    --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo '{"slots":{}}')
  for SLOT in 0 1; do
    SLOT_ISSUE=$(echo "$SLOTS_JSON" | jq -r --arg s "$SLOT" '.slots[$s].issueNumber // ""')
    [[ -z "$SLOT_ISSUE" || "$SLOT_ISSUE" == "null" ]] && continue
    COLUMN_KNOWN=1
    ISSUE_META=$(gh issue view "$SLOT_ISSUE" --repo JakubAnderwald/drafto \
      --json state,projectItems 2>>"$LOG_FILE" || echo "")
    if [[ -z "$ISSUE_META" ]]; then
      # projectItems needs the token's project scope; the state alone still
      # tells a closed issue, which frees its slot whatever its column.
      COLUMN_KNOWN=0
      ISSUE_META=$(gh issue view "$SLOT_ISSUE" --repo JakubAnderwald/drafto \
        --json state 2>>"$LOG_FILE" || echo "")
    fi
    if [[ -z "$ISSUE_META" ]]; then
      log "WARNING: slot $SLOT issue #$SLOT_ISSUE: gh issue view failed; leaving slot for next tick"
      continue
    fi
    ISSUE_STATE=$(echo "$ISSUE_META" | jq -r '.state // ""' 2>/dev/null || echo "")
    SLOT_COLUMN=""
    if [[ "$COLUMN_KNOWN" -eq 1 ]]; then
      SLOT_COLUMN=$(echo "$ISSUE_META" | jq -r \
        '[(.projectItems // [])[] | select(.title == "Drafto Factory")] | .[0].status.name // ""' 2>/dev/null || echo "")
      # No card on the Drafto Factory board (the board renamed, or swapped via
      # FACTORY_PROJECT_ID) reads as unknown, not as "left": guessing wrong
      # would free the slots of cards being worked on.
      [[ -n "$SLOT_COLUMN" ]] || COLUMN_KNOWN=0
    fi
    if [[ "$COLUMN_KNOWN" -eq 0 && "$ISSUE_STATE" == "OPEN" ]]; then
      log "WARNING: slot $SLOT issue #$SLOT_ISSUE: couldn't read its column on the Drafto Factory board; leaving slot for next tick"
      continue
    fi
    STILL_ACTIVE=$(jq -n --arg state "$ISSUE_STATE" --arg col "$SLOT_COLUMN" \
      '($state == "OPEN") and ($col == "In Progress" or $col == "In Review" or $col == "Testing")')
    if [[ "$STILL_ACTIVE" != "true" ]]; then
      log "Slot $SLOT: issue #$SLOT_ISSUE left In Progress/In Review/Testing (now: ${SLOT_COLUMN:-unknown}, $ISSUE_STATE); releasing slot + worktree"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        # A detached implement run still working for it (ADR-0085) is stopped
        # first, before the slot goes: while anything of it is alive, the slot
        # and the worktree stay, and the next sweep tries again.
        if ! implement_lane_stop "$SLOT_ISSUE" "card left In Progress/In Review/Testing"; then
          log "Slot $SLOT: keeping slot + worktree for #$SLOT_ISSUE while its detached implement run may still be alive"
          continue
        fi
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$SLOT" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        # Not necessarily done with the issue: a card in In Test, or moved to
        # Blocked by a retry-exhausted path, still has an OPEN PR, so the branch
        # is only deleted once no live PR points at it.
        remove_worktree_for "$SLOT_ISSUE"
      fi
    fi
  done

  # ── 1b. CodeRabbit CLI run housekeeping (ADR-0036) ──
  # Collect a background CLI review that finished since the last tick BEFORE the
  # In Review loop reads threads, so its findings enter this tick's fix loop.
  # Runs whether or not FACTORY_CR_CLI is on (off, it only terminates and
  # discards a leftover run, never posts); never fails the tick.
  cr_cli_housekeeping

  # ── 1c. Verification shell-lane housekeeping (ADR-0053) ──
  # Collect a finished shell run BEFORE the Testing sweep decides, so a lane
  # that reported since the last tick lets its card promote this tick. Runs
  # whether or not FACTORY_VERIFY is on (off, it only winds a run down). A run
  # that hit a Claude session limit pauses the factory; the tick ends there,
  # as it does when any other claude call hits one.
  verify_shell_housekeeping
  if [[ "${VERIFY_SESSION_LIMITED:-0}" == "1" ]]; then
    log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi

  # ── 1d. Device-lane housekeeping (ADR-0106) ──
  # Collect a finished device run before the Testing sweep decides, and post
  # the follow-up comment of any run that ended since the last tick (never
  # moving its card). A no-op until the lane is switched on or has run once.
  verify_device_housekeeping

  # ── 1e. Pending follow-up issues (ADR-0114) ──
  # File the follow-up issues a gh failure kept from being filed when their
  # session ended. A no-op while the pending dir is empty.
  followup_retry_pending

  # ── 2. In Review → In Test ──
  if ! REVIEW_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "In Review" 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items In Review failed (transient?); skipping --watch this tick"
    exit 0
  fi
  REVIEW_COUNT=$(echo "$REVIEW_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$REVIEW_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric REVIEW_COUNT='$REVIEW_COUNT'"; exit 1
  fi
  log "--watch (phase=$PHASE): $REVIEW_COUNT In Review item(s)"
  # CI gate reads branch-protection required contexts (advisory bots ignored).
  fetch_required_contexts
  # Cards a detached implement run still holds (ADR-0085): not touched here
  # until --implement has collected the run. If that can't be read, no In
  # Review card is worked this tick (a push could land beside a running
  # implement).
  if [[ "$REVIEW_COUNT" -gt 0 ]]; then implement_lane_held_issues || true; fi

  WATCH_PROMPT_TEXT=""
  if [[ "$DRY_RUN" -eq 0 && "$REVIEW_COUNT" -gt 0 ]]; then WATCH_PROMPT_TEXT=$(cat "$WATCH_PROMPT_FILE"); fi

  for ((IDX=0; IDX<REVIEW_COUNT; IDX++)); do
    ITEM=$(echo "$REVIEW_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')
    if CARD_OPT_OUT=$(card_opted_out "$ITEM_LABELS"); then
      log "Issue #$ISSUE_NUM: skipping ($CARD_OPT_OUT)"; continue
    fi

    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"; continue
    fi

    if implement_lane_holds "$ISSUE_NUM"; then
      log "Issue #$ISSUE_NUM: a detached implement run is still running or uncollected; skipping until --implement collects it"; continue
    fi
    # Unreadable ledger: any card may be held. Every write to a PR branch or
    # worktree (fix and conflict passes, the migration renumber, the
    # behind-main update) and the In Test hand-off happen below, so the card
    # waits for a tick that can read it.
    if [[ "$IMPLEMENT_LIVE_KNOWN" -eq 0 ]]; then
      log "Issue #$ISSUE_NUM: the detached implement runs couldn't be read; leaving the card for the next tick"; continue
    fi

    PR_OBJ=$(find_prior_pr "$ISSUE_NUM")
    if [[ -z "$PR_OBJ" || "$PR_OBJ" == "null" ]]; then
      log "Issue #$ISSUE_NUM: In Review but no factory PR found; skipping (implement may not have completed)"
      continue
    fi
    PR_NUM=$(echo "$PR_OBJ" | jq -r '.number')
    PR_URL=$(echo "$PR_OBJ" | jq -r '.url')

    # Pull CI rollup + the Vercel preview URL from the PR in one call.
    # headRefOid rides along (no extra API call): the In Test hand-off keys its
    # scenario/beta idempotency on the exact commit that CI went green on.
    # labels feed the hosted-config gate's hosted-config-applied check.
    PR_VIEW=$(gh pr view "$PR_NUM" --repo JakubAnderwald/drafto \
      --json state,mergeable,statusCheckRollup,comments,headRefOid,labels 2>>"$LOG_FILE" || echo "")
    if [[ -z "$PR_VIEW" ]]; then
      log "WARNING: gh pr view #$PR_NUM failed (transient?); skipping this tick"; continue
    fi

    # Migration approval (ADR-0078), every tick the card is in In Review: the
    # label covers the migration SQL it was first seen with, so a fix pass or a
    # conflict pass that changes that SQL voids it here, a tick after the push.
    # Reads the head and labels from PR_VIEW; the changed files are fetched only
    # when the label is on and the head isn't the one recorded. It never holds
    # the card or changes what happens to it below.
    migration_approval_vouch_view "$ISSUE_NUM" "$PR_NUM" "$PR_VIEW" || true

    # Gate only on branch-protection *required* contexts: an advisory bot's red
    # or pending check (e.g. CodeRabbit, including its "Review rate limited"
    # status) must not trigger the fix loop or block the In Test advance. The
    # helpers normalise the CheckRun/StatusContext rollup and fall back to
    # counting all checks when the required set is unknown.
    FAILING=$(pr_failing_required "$PR_VIEW")
    PENDING=$(pr_pending_required "$PR_VIEW")
    [[ "$FAILING" =~ ^[0-9]+$ ]] || FAILING=0
    [[ "$PENDING" =~ ^[0-9]+$ ]] || PENDING=0

    # Vercel preview URL: the Vercel bot posts a comment with the preview link,
    # and the deployment also surfaces as a rollup target URL. Search both.
    PREVIEW_URL=$(pr_preview_url "$PR_VIEW")

    # A PR that conflicts with main is a fix-loop trigger of its own, handled
    # before anything that reads CI (ADR-0061). GitHub runs no pull_request
    # workflows on a conflicting head, so its rollup is stale or empty: the
    # PENDING / ci_required_green waits below would hold it forever, and stale
    # green checks would wave it on to In Test. UNKNOWN (GitHub still computing)
    # is not a conflict; the next tick reads it again.
    CONFLICTING=0
    if [[ "$(echo "$PR_VIEW" | jq -r '.mergeable // ""')" == "CONFLICTING" ]]; then
      CONFLICTING=1
    fi

    # Unresolved inline review threads are a fix-loop trigger in their own right.
    # Before this, the whole fix path was gated on failing CI, so a green PR with
    # ten findings sailed through to In Test and the findings were force-resolved
    # unread at merge. A query failure yields "[]" and simply defers to the next
    # tick — --release fails closed on the same query, so nothing merges blind.
    #
    # Only consult threads once CI has SETTLED. CodeRabbit posts its findings
    # within a minute of the PR opening, long before CI finishes; triggering on
    # them while checks are still queued would push a fix commit on top of an
    # in-flight run, invalidate it, and — since watch_bound_thread_loop spends an
    # attempt whenever FAILING is 0 — burn the retry budget toward Blocked while
    # CI never gets a stable head to finish against. Failing CI is handled first
    # on its own; threads are a green-PR concern. A conflict pass leaves them
    # for the pass after it, once CI has run on the merged head.
    REVIEW_THREADS="[]"
    THREAD_COUNT=0
    if [[ "$CONFLICTING" -eq 0 && "$FAILING" -eq 0 && "$PENDING" -eq 0 ]] && ci_required_green "$PR_VIEW"; then
      REVIEW_THREADS=$(fetch_review_threads "$PR_NUM" 2>>"$LOG_FILE" || echo "[]")
      [[ -n "$REVIEW_THREADS" ]] || REVIEW_THREADS="[]"
      THREAD_COUNT=$(echo "$REVIEW_THREADS" | jq 'length' 2>/dev/null || echo "0")
      [[ "$THREAD_COUNT" =~ ^[0-9]+$ ]] || THREAD_COUNT=0
    fi

    # Required checks that never judged the code (no runner, or timed out while
    # setting up — classify_failing_required) are not something a fix pass can
    # repair: re-run them instead of spending a Claude attempt, and
    # once the re-runs are spent tell the operator rather than loop the fix
    # agent. Only with a known required set — the all-checks fallback
    # would classify advisory bots too. Not on a conflicting head: re-running
    # checks there judges code that is about to be replaced by the merge.
    if [[ "$CONFLICTING" -eq 0 && "$FAILING" -gt 0 && "${REQUIRED_CONTEXTS_JSON:-[]}" != "[]" ]]; then
      WATCH_HEAD_SHA=$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')
      if [[ -z "$WATCH_HEAD_SHA" ]]; then
        log "WARNING: PR #$PR_NUM has no head SHA in the snapshot (transient?); skipping this tick"; continue
      fi
      case "$(classify_failing_required "$PR_VIEW")" in
        infra)
          recover_cancelled_ci "$ISSUE_NUM" "$PR_NUM" "$WATCH_HEAD_SHA" "$PR_VIEW" "In Review"
          continue ;;
        unknown)
          log "WARNING: couldn't look up PR #$PR_NUM's cancelled jobs (transient?); skipping this tick"
          continue ;;
      esac
      # Red CI a no-op fix pass already looked at, on the same head with the
      # same failing checks or some of them (ADR-0102): another Claude pass
      # would find nothing new. Re-run the checks in bash, or park the card in
      # Blocked once the re-runs are spent. `|| true`: this loop runs under
      # `set -e`, and one card's hiccup must not end the tick for the rest.
      # The migration renumber gate (ADR-0077) runs first, as it does before a
      # fix pass: main may have merged a newer migration since the noop pass,
      # and a re-run can't fix that. A failing job that can't be read this tick
      # (ci_noop_repeat exit 2) skips the card: neither a park nor a fix pass
      # should rest on a GitHub hiccup (ADR-0111).
      NOOP_REPEAT=0
      ci_noop_repeat "$ISSUE_NUM" "$PR_VIEW" || NOOP_REPEAT=$?
      if [[ "$NOOP_REPEAT" -eq 2 ]]; then
        log "WARNING: couldn't read PR #$PR_NUM's failing jobs to compare with its no-op record (transient?); skipping this tick"
        continue
      fi
      if [[ "$NOOP_REPEAT" -eq 0 ]]; then
        migration_renumber_gate "$ISSUE_NUM" "$PR_NUM" "$WATCH_HEAD_SHA" "In Review" || true
        [[ "$MIGRATION_RENUMBER_RESULT" == "renumbered" ]] && continue
        recover_noop_red_ci "$ISSUE_NUM" "$ITEM_ID" "$PR_NUM" "$WATCH_HEAD_SHA" "$PR_VIEW" || true
        continue
      fi
    fi

    if [[ "$FAILING" -gt 0 || "$THREAD_COUNT" -gt 0 || "$CONFLICTING" -eq 1 ]]; then
      if [[ "$CONFLICTING" -eq 1 ]]; then
        log "Issue #$ISSUE_NUM: PR #$PR_NUM conflicts with main → conflict pass"
      elif [[ "$FAILING" -gt 0 ]]; then
        log "Issue #$ISSUE_NUM: PR #$PR_NUM has $FAILING failing check(s), $THREAD_COUNT open thread(s) → fix loop"
      else
        log "Issue #$ISSUE_NUM: PR #$PR_NUM is green but has $THREAD_COUNT open review thread(s) → fix loop"
      fi

      # Migration renumber (ADR-0077), before the conflict pass's merge-main and
      # before a fix pass spends an attempt: red CI or a conflict after main
      # moved can be a migration this PR adds that no longer sorts after main's.
      # The gate renames it mechanically and updates the branch, with no Claude
      # run and no attempt spent; the card then waits for CI on the new head.
      # A plan that needs a person, or a spent renumber budget, posts its
      # comment and the pass goes ahead as before, so the watch prompt's
      # "Migration order" recipe stays the fallback; so does an error.
      if [[ "$CONFLICTING" -eq 1 || "$FAILING" -gt 0 ]]; then
        migration_renumber_gate "$ISSUE_NUM" "$PR_NUM" "$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')" "In Review" || true
        [[ "$MIGRATION_RENUMBER_RESULT" == "renumbered" ]] && continue
      fi

      # Retry budget for the fix loop.
      ATTEMPTS=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-attempts "$ISSUE_NUM" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "0")
      [[ "$ATTEMPTS" =~ ^[0-9]+$ ]] || ATTEMPTS=0
      if [[ "$ATTEMPTS" -ge "$FACTORY_MAX_ATTEMPTS" ]]; then
        log "Issue #$ISSUE_NUM: watch retry budget exhausted ($ATTEMPTS); advancing to Blocked"
        if [[ "$DRY_RUN" -eq 0 ]]; then
          if [[ "$CONFLICTING" -eq 1 ]]; then
            EXHAUSTED_WHAT="merge \`main\` into PR #$PR_NUM and resolve its conflicts"
          else
            EXHAUSTED_WHAT="get PR #$PR_NUM to green CI with every review thread answered"
          fi
          gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
            --body "🏭 **Fix retry budget exhausted ($ATTEMPTS attempts).**

The factory could not $EXHAUSTED_WHAT after $ATTEMPTS fix passes. \
A human should take a look. Reset with \
\`node scripts/lib/state-cli.mjs factory:reset-attempts $ISSUE_NUM\` once fixed.

<!-- drafto-factory-retry-exhausted -->" >>"$LOG_FILE" 2>&1 || true
          transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
          # The slot is still held from the --implement run that opened this PR.
          # Leaving it held is what armed the sweep to delete a branch backing an
          # open PR — the #463 failure. Release it, keeping the branch.
          release_slot_and_worktree "$ISSUE_NUM"
        fi
        continue
      fi

      # Build the watch bundle: approved plan + PR + CI summary + unresolved comments.
      if ! ISSUE_RECORD=$(fetch_issue_record "$ISSUE_NUM"); then
        log "WARNING: fetch_issue_record failed for #$ISSUE_NUM; skipping"; continue
      fi
      if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
        log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM; skipping"; continue
      fi
      PLAN_COMMENT_JSON=$(extract_plan_comment "$COMMENTS_JSON")
      [[ -n "$PLAN_COMMENT_JSON" ]] || PLAN_COMMENT_JSON="null"
      # Only the required failures the fix agent can act on — never hand it an
      # advisory bot's red (e.g. CodeRabbit) to "fix". Falls back to all reds
      # when the required set is unknown. None on a conflict pass: they belong
      # to the head the merge replaces, and the pass resolves the merge only.
      CI_SUMMARY=""
      [[ "$CONFLICTING" -eq 1 ]] || CI_SUMMARY=$(pr_failing_required_summary "$PR_VIEW")
      # Also drop the CodeRabbit CLI lane's PR-conversation summary (ADR-0036).
      # It lists the findings that did NOT become threads (lower severities,
      # outside the diff, next to an existing thread, past the thread cap,
      # rejected by GitHub, or a run whose head moved on), in vendor prose phrased
      # as orders; the lane records cli-partial when a serious one ends up there. A conversation comment can't be resolved, so it
      # would reach every later fix pass as feedback and pull those findings back
      # in. Only the owner identity posts it: the author check stops a public
      # commenter hiding a comment by pasting the marker. The Claude review summary
      # (drafto-factory-code-review) stays — it is meant to be acted on.
      UNRESOLVED=$(echo "$PR_VIEW" | jq -c '
        [ .comments[]? | select((.author.login // "") | test("vercel|github-actions"; "i") | not)
          | select(((.author.login // "") == "JakubAnderwald"
                    and ((.body // "") | contains("<!-- drafto-factory-cr-cli sha="))) | not)
          | { id: .id, user: { login: (.author.login // "") },
              authorAssociation: (.authorAssociation // "NONE"), body: (.body // "") } ]')
      [[ -n "$UNRESOLVED" ]] || UNRESOLVED="[]"
      # A conflict pass commits nothing but the merge, so it gets no feedback
      # to act on; a later pass picks the comments up again.
      [[ "$CONFLICTING" -eq 1 ]] && UNRESOLVED="[]"

      # A conflict pass builds its bundle after the merge, with the result in
      # it (below); only a dry run, which never merges, needs one here.
      BUNDLE=""
      if [[ "$CONFLICTING" -eq 0 || "$DRY_RUN" -eq 1 ]]; then
        if ! BUNDLE=$(build_watch_bundle "$ISSUE_RECORD" "$PLAN_COMMENT_JSON" "$PR_OBJ" "$CI_SUMMARY" "$UNRESOLVED" "$ATTEMPTS" "$COMMENTS_JSON" "$REVIEW_THREADS"); then
          log "ERROR: build_watch_bundle failed for #$ISSUE_NUM"; continue
        fi
      fi

      if [[ "$DRY_RUN" -eq 1 ]]; then
        [[ "$CONFLICTING" -eq 1 ]] && log "DRY-RUN: would merge origin/main into PR #$PR_NUM's branch before invoking claude"
        log "DRY-RUN: watch bundle for #$ISSUE_NUM (printed to stdout only)"
        echo "$BUNDLE"; continue
      fi

      # Resume the worktree (recreate if a prior cleanup removed it).
      SLOT=$(slot_for_issue "$ISSUE_NUM")
      if [[ -z "$SLOT" ]]; then
        log "Issue #$ISSUE_NUM: no slot free to resume the fix; deferring"; continue
      fi
      if ! slot_acquire "$SLOT" "$ISSUE_NUM" "$$"; then
        continue
      fi
      WT_ERR_FILE=$(mktemp -t factory-wt-err)
      if ! WT_JSON=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" add --issue "$ISSUE_NUM" \
          --root "$REPO_ROOT" --base origin/main --fetch 2>"$WT_ERR_FILE"); then
        # Release the slot we just acquired, mirroring the --implement site: an
        # unreachable origin now fails the add instead of silently branching
        # from base, and holding both slots through a network fault would
        # starve --implement for as long as it lasts.
        log "ERROR: worktree resume failed for #$ISSUE_NUM: $(worktree_cli_error "$WT_ERR_FILE"); releasing slot $SLOT"
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:slot-release "$SLOT" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        continue
      fi
      cat "$WT_ERR_FILE" >>"$LOG_FILE" 2>/dev/null || true; rm -f "$WT_ERR_FILE"
      WT_PATH=$(echo "$WT_JSON" | jq -r '.path')
      log "Issue #$ISSUE_NUM: worktree $WT_PATH (branchReused=$(echo "$WT_JSON" | jq -r '.branchReused // false'), fromRemote=$(echo "$WT_JSON" | jq -r '.fromRemote // false'), base=$(echo "$WT_JSON" | jq -r '.base // ""'))"
      log_worktree_leftovers "$ISSUE_NUM" "$WT_JSON"

      # Conflict pass (ADR-0061): bash merges main in, before the install so
      # the agent's checks run against the merged lockfile. What git merges on
      # its own is pushed without a Claude run or an attempt; the agent gets
      # the merge only when it stopped on conflicts or left two ADRs sharing a
      # number. The ADR index merges with git's union driver (ADR-0105), so two
      # new index rows no longer stop it; an ADR the merged index lists twice
      # goes to the agent like a number clash. Every way out of the pass below
      # rolls back what didn't land.
      MERGE_JSON=""
      MERGE_BEFORE=""
      if [[ "$CONFLICTING" -eq 1 ]]; then
        MERGE_ERR_FILE=$(mktemp -t factory-merge-err)
        if ! MERGE_JSON=$(node "$SCRIPT_DIR/lib/worktree-cli.mjs" merge-main --path "$WT_PATH" 2>"$MERGE_ERR_FILE"); then
          log "ERROR: merging main into PR #$PR_NUM failed for #$ISSUE_NUM: $(worktree_cli_error "$MERGE_ERR_FILE"); spending one attempt"
          rm -f "$MERGE_ERR_FILE"
          rollback_conflict_pass "$WT_PATH" ""
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          continue
        fi
        rm -f "$MERGE_ERR_FILE"
        MERGE_STATUS=$(echo "$MERGE_JSON" | jq -r '.status // ""' 2>/dev/null || echo "")
        MERGE_BEFORE=$(echo "$MERGE_JSON" | jq -r '.before // ""' 2>/dev/null || echo "")
        # An ADR clash is two ADR files sharing a number, or the ADR index
        # listing one ADR twice: the union merge (ADR-0105) keeps both sides'
        # version of a row they both edited.
        ADR_CLASHES=$(echo "$MERGE_JSON" | jq '((.adrCollisions // []) | length) + ((.adrIndexDuplicates // []) | length)' 2>/dev/null || echo "0")
        [[ "$ADR_CLASHES" =~ ^[0-9]+$ ]] || ADR_CLASHES=0
        log "Issue #$ISSUE_NUM: merged origin/main into PR #$PR_NUM's branch: $MERGE_STATUS (conflicted: $(echo "$MERGE_JSON" | jq -r '(.conflictedFiles // []) | join(", ")'); ADR clashes: $ADR_CLASHES)"
        case "$MERGE_STATUS" in
          unreachable)
            # Nothing was touched; like a failed worktree resume, a network
            # blip is no reason to spend the card's budget.
            log "WARNING: couldn't fetch origin/main for PR #$PR_NUM ($(echo "$MERGE_JSON" | jq -r '.detail // "no detail"')); retrying next tick"
            continue
            ;;
          up-to-date|clean)
            # A merge git made on its own can still leave a migration that no
            # longer sorts after main's (ADR-0077), when the renumber gate above
            # couldn't rename it mechanically (a plan that needs a person, a
            # spent budget, an error). CI would go red on it, so it isn't pushed
            # as it stands: like an ADR clash, the agent gets the merge and
            # renumbers on top of it (the watch prompt's conflict pass), and
            # merge-check refuses a resolution that still leaves one. Only a
            # merge git just made goes to the agent: up-to-date made none (the
            # branch already holds main), so it waits for GitHub as before, and
            # the red CI reaches the fix loop on a later tick.
            MIG_ERRORS=0
            if [[ "$MERGE_STATUS" == "clean" ]]; then
              MIG_ERRORS=$(echo "$MERGE_JSON" | jq '(.migrationErrors // []) | length' 2>/dev/null || echo "0")
              [[ "$MIG_ERRORS" =~ ^[0-9]+$ ]] || MIG_ERRORS=0
            fi
            if [[ "$MIG_ERRORS" -gt 0 ]]; then
              log "Issue #$ISSUE_NUM: merging main into PR #$PR_NUM leaves $MIG_ERRORS migration-order error(s) ($(echo "$MERGE_JSON" | jq -r '[(.migrationErrors // [])[] | .file] | join(", ")')); handing the merge to the agent"
            fi
            if [[ "$ADR_CLASHES" -eq 0 && "$MIG_ERRORS" -eq 0 ]]; then
              if [[ "$(echo "$MERGE_JSON" | jq -r '.ahead')" == "true" ]]; then
                if ! node "$SCRIPT_DIR/lib/worktree-cli.mjs" push --path "$WT_PATH" >>"$LOG_FILE" 2>&1; then
                  log "WARNING: pushing the merge to PR #$PR_NUM failed; rolling it back, spending one attempt"
                  rollback_conflict_pass "$WT_PATH" "$MERGE_BEFORE"
                  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
                  continue
                fi
                log "Issue #$ISSUE_NUM: pushed the merge to PR #$PR_NUM; CI runs on the new head"
              else
                # GitHub's mergeability lags a push by a moment; nothing to do.
                log "Issue #$ISSUE_NUM: PR #$PR_NUM already contains main; waiting for GitHub to recompute mergeability"
              fi
              continue
            fi
            ;;
          conflicts) ;;
          *)
            log "ERROR: git refused to merge main into PR #$PR_NUM ($(echo "$MERGE_JSON" | jq -r '.detail // "no detail"')); spending one attempt"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            continue
            ;;
        esac
        if ! BUNDLE=$(build_watch_bundle "$ISSUE_RECORD" "$PLAN_COMMENT_JSON" "$PR_OBJ" "$CI_SUMMARY" "$UNRESOLVED" "$ATTEMPTS" "$COMMENTS_JSON" "$REVIEW_THREADS" "$MERGE_JSON"); then
          log "ERROR: build_watch_bundle (conflict pass) failed for #$ISSUE_NUM; rolling the merge back"
          rollback_conflict_pass "$WT_PATH" "$MERGE_BEFORE"
          continue
        fi
      fi

      copy_worktree_env "$WT_PATH"
      seed_worktree_node_modules "$WT_PATH"
      # A package.json still holding conflict markers fails every install
      # attempt, each up to the cap; the agent installs once it has resolved
      # it. A conflicted pnpm-lock.yaml alone is fine: pnpm rewrites it.
      if [[ "$CONFLICTING" -eq 1 ]] \
          && echo "$MERGE_JSON" | jq -e '(.conflictedFiles // []) | any(test("(^|/)package\\.json$"))' >/dev/null 2>&1; then
        log "Issue #$ISSUE_NUM: package.json conflicts; leaving the install to the agent after it resolves them"
      else
        log "Issue #$ISSUE_NUM: seeding node_modules (clonefile) + reconciling deps (--watch, slot $SLOT, cap ${INSTALL_TIMEOUT_SEC}s)"
        run_pnpm_install "$WT_PATH" || log "WARNING: install failed/timed out for #$ISSUE_NUM --watch; proceeding"
      fi

      CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
        "$WATCH_PROMPT_TEXT" "$BUNDLE")
      log "Invoking claude for #$ISSUE_NUM (--watch fix, slot $SLOT, cap ${WATCH_TIMEOUT_SEC}s, effort=$FACTORY_WATCH_EFFORT, model=$FACTORY_MODEL)"
      CLAUDE_OUTPUT_FILE=$(mktemp -t factory-agent-out.XXXXXX)
      CLAUDE_START_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      EXIT_CODE=0
      ( cd "$WT_PATH" && CLAUDE_CALL_TIMEOUT_SEC="$WATCH_TIMEOUT_SEC" \
          node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --effort "$FACTORY_WATCH_EFFORT" --no-chrome --strict-mcp-config --model "$FACTORY_MODEL" ) \
          >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?

      if [[ $EXIT_CODE -ne 0 ]]; then
        [[ $EXIT_CODE -eq 124 ]] && log "WARNING: claude timed out for #$ISSUE_NUM --watch fix" \
          || log "ERROR: claude exited $EXIT_CODE for #$ISSUE_NUM --watch fix"
        cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
        # Never leave the worktree mid-merge: the next tick's resume would refuse it.
        [[ "$CONFLICTING" -eq 1 ]] && rollback_conflict_pass "$WT_PATH" "$MERGE_BEFORE"
        # Session limit (never a 124 timeout)? Pause until reset, don't bump.
        if [[ $EXIT_CODE -ne 124 ]] && check_session_limit "$WT_PATH" "$CLAUDE_START_ISO"; then
          rm -f "$CLAUDE_OUTPUT_FILE"
          pause_for_session_limit
          log "=== factory-agent --$MODE_NAME completed in $(( $(date +%s) - START_TIME ))s ==="
          exit 0
        fi
        rm -f "$CLAUDE_OUTPUT_FILE"
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        continue
      fi
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
      followup_file_from_output "$ISSUE_NUM" watch "$CLAUDE_OUTPUT_FILE"
      SUMMARY_LINE=$(grep -E '^issue=[0-9]+ action=[a-z]+ pr=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
      rm -f "$CLAUDE_OUTPUT_FILE"
      WACTION=$(echo "${SUMMARY_LINE:-}" | sed -E 's/.*action=([^ ]+).*/\1/')

      # A conflict pass is judged by its result, not the agent's word. Only a
      # pass that didn't land spends an attempt: a verified merge is progress,
      # and charging it would let one resolution tip a card that spent its
      # budget on CI fixes into Blocked. A run that can't resolve still ends
      # there, after FACTORY_MAX_ATTEMPTS failed passes.
      if [[ "$CONFLICTING" -eq 1 ]]; then
        if [[ "$WACTION" == "fixed" ]] && conflict_pass_verified "$WT_PATH" "$PR_NUM" "$MERGE_JSON"; then
          log "Issue #$ISSUE_NUM: conflict pass merged main into PR #$PR_NUM; leaving In Review for CI on the new head"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastWatchAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        else
          if [[ "$WACTION" == "fixed" ]]; then
            log "WARNING: conflict pass for #$ISSUE_NUM said fixed, but $CONFLICT_PASS_WHY; rolling back, spending one attempt"
          else
            log "Issue #$ISSUE_NUM: conflict pass ended '${WACTION:-no directive}'; rolling back, spending one attempt"
          fi
          rollback_conflict_pass "$WT_PATH" "$MERGE_BEFORE"
          if [[ "$WACTION" == "blocked" ]]; then
            transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastError "watcher returned blocked (conflict pass)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          fi
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        fi
        continue
      fi

      case "$WACTION" in
        fixed)
          log "Issue #$ISSUE_NUM: pushed a fix; leaving In Review for CI re-check next tick"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastWatchAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          watch_bound_thread_loop
          ;;
        noop)
          log "Issue #$ISSUE_NUM: watcher found nothing actionable (transient CI?); leaving In Review"
          watch_bound_thread_loop
          # A no-op pass on red CI is a wasted Claude run. Cancelled-before-a-
          # runner checks never get here (re-run above), so what's left is a red
          # the agent can't fix: spend an attempt so it ends in Blocked, not an
          # endless loop (--release hands red Approved cards back here — ADR-0041).
          # Also record the head and the red checks (ciNoop): the next tick that
          # sees the same re-runs them in bash instead of another Claude pass,
          # and parks the card in Blocked once the re-runs are spent (ADR-0102).
          if [[ "$FAILING" -gt 0 ]]; then
            log "Issue #$ISSUE_NUM: no-op fix pass on $FAILING failing required check(s); spending one attempt"
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
            record_ci_noop "$ISSUE_NUM" "$PR_VIEW"
          fi
          ;;
        blocked)
          transition_status "$ITEM_ID" "$ISSUE_NUM" "Blocked" || true
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastError "watcher returned blocked" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          ;;
        *)
          log "WARNING: no/unknown watcher action for #$ISSUE_NUM; bumping attempts"
          node "$SCRIPT_DIR/lib/state-cli.mjs" factory:bump-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          ;;
      esac
      continue
    fi

    if [[ "$PENDING" -gt 0 ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM has $PENDING required check(s) still running; waiting"
      continue
    fi

    # Confirm required checks are actually green — a required context could be
    # missing from the rollup (not failing, not pending, just absent). Advisory
    # non-required reds (CodeRabbit) are intentionally ignored here.
    if ! ci_required_green "$PR_VIEW"; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM required checks not all green yet; waiting"
      continue
    fi

    # Required CI green. The changed files decide what "testable" even means
    # here, so fetch them once and derive the platforms.
    if ! INTEST_DIFF_FILES=$(gh pr diff "$PR_NUM" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
      # --name-only still fetches the whole diff, so a diff GitHub finds too
      # large (HTTP 406: over 300 files or 20,000 lines) fails here on every
      # tick and the card never reaches its code review. The files endpoint has
      # no such limit; only when it fails too is this a transient skip.
      if ! INTEST_DIFF_FILES=$(pr_file_stats "$PR_NUM" | cut -f2) || [[ -z "$INTEST_DIFF_FILES" ]]; then
        log "WARNING: gh pr diff #$PR_NUM failed (transient?); skipping this tick"; continue
      fi
      log "Issue #$ISSUE_NUM: gh pr diff refused PR #$PR_NUM's diff (too large?); took its changed files from the files API"
    fi
    INTEST_PLATFORMS=$(printf '%s\n' "$INTEST_DIFF_FILES" | node "$SCRIPT_DIR/lib/dispatch-release.mjs" derive-platforms --diff-file - 2>>"$LOG_FILE" || echo '{}')
    WEB_TOUCHED=$(echo "$INTEST_PLATFORMS" | jq -r '.web // false' 2>/dev/null || echo "false")

    # A Vercel preview is the test artefact for a web change, so a web PR still
    # waits for one. For a native-only PR the preview exercises nothing — gating
    # on it would deadlock the card behind a URL that means nothing to the test.
    if [[ "$WEB_TOUCHED" == "true" && -z "$PREVIEW_URL" ]]; then
      log "Issue #$ISSUE_NUM: CI green but no Vercel preview URL yet; waiting"
      continue
    fi
    HEAD_SHA=$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')

    # A head that only merges main into the commit just reviewed (the
    # behind-main gate below updated the branch) inherits that commit's code
    # review and CodeRabbit coverage instead of being reviewed again (ADR-0070).
    [[ "$DRY_RUN" -eq 1 ]] || carry_across_branch_update "$ISSUE_NUM" "$HEAD_SHA" || true

    # Code review, once per head SHA, on a fully-green PR. Reviewing earlier
    # would burn a pass on code that is still moving; reviewing here means the
    # diff is stable and this is the last stop before a human is asked to test.
    # Any finding becomes an inline review thread, which the next tick picks up
    # via the fix loop above — so we stop here and let the card come round again
    # rather than promoting on the same tick (ADR-0035).
    LAST_REVIEW_SHA=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$ISSUE_NUM" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" | jq -r '.lastReviewSha // ""' 2>/dev/null || echo "")
    if [[ -n "$HEAD_SHA" && "$LAST_REVIEW_SHA" != "$HEAD_SHA" ]]; then
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would code-review #$ISSUE_NUM PR #$PR_NUM at ${HEAD_SHA:0:12}"
      else
        review_stage "$ISSUE_NUM" "$PR_NUM" "$PR_OBJ" "$HEAD_SHA" "$INTEST_DIFF_FILES" || true
        continue
      fi
    fi

    # CodeRabbit gap-fill lane (ADR-0036). This is the converged state — required
    # CI green, preview present if needed, no open threads, Claude review already
    # run for HEAD_SHA — so the diff is stable and a CLI run started here isn't
    # wasted on a commit the fix loop is about to replace. A hold keeps the card in
    # In Review only while CodeRabbit may still cover this SHA; coderabbit-cli.mjs
    # bounds it (FACTORY_CR_HOLD_MAX_MIN plus the run timeout) and the gate fails
    # open, so the lane can delay a card but never strand it.
    CR_NOTE=""
    if [[ "${FACTORY_CR_CLI:-0}" == "1" && -n "$HEAD_SHA" ]]; then
      if ! cr_lane_gate "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA"; then
        continue
      fi
    fi

    # Hosted-config gate (ADR-0065), the last stop before both promotion paths:
    # Testing (verify_enter) and In Test each dispatch betas that run against
    # prod. A PR whose supabase/config.toml adds hosted settings stays in In
    # Review until dev and prod have them. Every new commit comes back through
    # here, so the In Test sweep's re-dispatch never needs its own check.
    IR_PR_LABELS=$(echo "$PR_VIEW" | jq -r '(.labels // []) | map(.name) | join(",")' 2>/dev/null || echo "")
    if ! hosted_config_gate "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "$INTEST_DIFF_FILES" "$IR_PR_LABELS" "In Review"; then
      # A real hold waits on the operator to apply the config, possibly for
      # days: the card needn't keep a worktree slot through it (ADR-0070). A
      # tick held for a transient error keeps it.
      if [[ "$DRY_RUN" -eq 0 && "${HOSTED_CONFIG_HELD:-}" == "hold" ]]; then
        free_waiting_slot "$ISSUE_NUM" "$HEAD_SHA" "the hosted config"
      fi
      continue
    fi

    # Behind main? (ADR-0070.) The last check before either promotion, so it
    # runs once the card is otherwise ready, not while it waits on CI, the
    # preview, the CodeRabbit lane or the hosted config. The operator should
    # test, and approve, the code that will merge: PR #802 reached In Test five
    # minutes behind a desktop version bump on main, and its desktop beta could
    # never upload because the store had closed the old version's train.
    # update-branch merges main in (no rebase: the factory never force-pushes).
    # CI re-runs on the merged head, which inherits this commit's code review
    # and CodeRabbit coverage (carry_across_branch_update above). Every attempt
    # counts toward FACTORY_MAX_BRANCH_UPDATES, so a busy main can't hold the
    # card in In Review: once spent, it goes on as it stands and --release
    # updates it at merge time. "" (the compare failed) also goes on.
    BEHIND_BY=$(pr_behind_main "$HEAD_SHA")
    if [[ -n "$BEHIND_BY" && "$BEHIND_BY" -gt 0 ]]; then
      # Main may have moved past a migration this PR adds (ADR-0077). Renumber
      # it first, so CI on the updated head doesn't go red for migration order;
      # the gate updates the branch itself and spends no branch update. When it
      # can't (a plan that needs a person, a spent budget, an error), the
      # update below goes ahead as before and the fix loop's recipe takes the
      # red CI.
      migration_renumber_gate "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "In Review" "$INTEST_DIFF_FILES" || true
      [[ "$MIGRATION_RENUMBER_RESULT" == "renumbered" ]] && continue
      # The card keeps its slot and worktree after an update: CI may still send
      # it to the fix loop, and a resume fast-forwards the worktree to the
      # merge, setting any uncommitted leftovers aside (worktree-cli).
      update_behind_pr "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "$BEHIND_BY" "before In Test"
      [[ "$BRANCH_UPDATE_RESULT" == "skipped" ]] || continue
    fi

    # Pre-In-Test verification (ADR-0053). With FACTORY_VERIFY=1 (and the canary
    # label, when one is set, and the Testing column ready) a card whose head has
    # no verification report yet stops in Testing: verify_enter moves it there,
    # writes the scenario and dispatches the betas, and the Testing sweep below
    # promotes it to In Test with the report. CR_NOTE travels with it and is
    # kept for the report. With the switch off verify_target_status returns at
    # once and the promotion below runs exactly as before; a failed move to
    # Testing falls through to it too.
    if verify_target_status "$ISSUE_NUM" "$HEAD_SHA" "$ITEM_LABELS" \
        && verify_enter "$ITEM_ID" "$ISSUE_NUM" "$PR_NUM" "$PR_OBJ" "$PR_VIEW" "$HEAD_SHA" \
          "$INTEST_DIFF_FILES" "$INTEST_PLATFORMS" "$CR_NOTE"; then
      continue
    fi

    # Threads are guaranteed zero here: any open thread would have entered the
    # fix loop above, which always `continue`s. The CodeRabbit lane doesn't break
    # that — a finished CLI run's findings are posted by cr_cli_housekeeping at the
    # top of the tick, before fetch_review_threads reads them.
    log "Issue #$ISSUE_NUM: required CI green (platforms: $(echo "$INTEST_PLATFORMS" | jq -c . 2>/dev/null)) → In Test"
    # The hand-off runs here even for a commit that already has a scenario (a
    # card handed back to In Review without a new commit); it then records the
    # SHA without invoking the writer (ADR-0082), and only a commit with no
    # real scenario yet gets one written. A commit that went through
    # pre-In-Test verification had its scenario written with the verification
    # platforms (packages/shared/ counts as web, ADR-0053 5C), so a rewrite
    # keeps that variant and its ### Web section; the betas keep
    # INTEST_PLATFORMS.
    SCENARIO_PLATFORMS=$(scenario_platforms "$ISSUE_NUM" "$HEAD_SHA" "$INTEST_DIFF_FILES" "$INTEST_PLATFORMS")
    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: would advance #$ISSUE_NUM to In Test and post a test scenario"
      INTEST_BETA=$(intest_dispatch_betas "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "$INTEST_PLATFORMS" 2>>"$LOG_FILE" || echo '{"dispatched":[],"skipped":[],"manualCommands":[]}')
      intest_handoff "$ISSUE_NUM" "$PR_NUM" "$PR_OBJ" "$PREVIEW_URL" "$(pr_failing_advisory "$PR_VIEW")" "$HEAD_SHA" "$INTEST_DIFF_FILES" "$SCENARIO_PLATFORMS" "$INTEST_BETA" "$CR_NOTE" || true
      continue
    fi
    # Advance FIRST: the card must reach In Test even if writing the scenario
    # fails. The comment is commentary; the transition is the state machine.
    transition_status "$ITEM_ID" "$ISSUE_NUM" "In Test" || true
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastWatchAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    # Reset the per-card CodeRabbit CLI run cap alongside attempts: a revision
    # round (In Test → feedback → In Review again) is new code and earns
    # CodeRabbit coverage again, instead of inheriting a cap spent on the last one.
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" crCliRuns "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    # Same for the behind-main update budget (ADR-0070).
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" branchUpdates "" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    # Surface any advisory (non-required) red checks — e.g. CodeRabbit — so the
    # operator can glance before Approving, even though they didn't block advance.
    # The CodeRabbit lane's coverage note (CR_NOTE, "" when covered or the lane is
    # off) travels as its own trailing argument, not inside ADVISORY: it is not a
    # check and must never be rendered as one.
    ADVISORY=$(pr_failing_advisory "$PR_VIEW")
    # Dispatch is its own step with its own SHA key, so a lane gated off here
    # (low disk, knob off) can still fire on a later tick.
    INTEST_BETA=$(intest_dispatch_betas "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "$INTEST_PLATFORMS" 2>>"$LOG_FILE" || echo '{"dispatched":[],"skipped":[],"manualCommands":[]}')
    intest_handoff "$ISSUE_NUM" "$PR_NUM" "$PR_OBJ" "$PREVIEW_URL" "$ADVISORY" "$HEAD_SHA" "$INTEST_DIFF_FILES" "$SCENARIO_PLATFORMS" "$INTEST_BETA" "$CR_NOTE" || true
  done

  # ── 2b. Testing sweep (pre-In-Test verification, ADR-0053) ──
  # Between the In Review loop and the In Test sweep, so a card the loop just
  # moved to Testing is looked at in the same tick, and a card promoted here
  # reaches the In Test sweep (feedback roll-back, browser candidates) in it
  # too. Runs with verification off as well, to drain the column.
  verify_sweep

  # ── In Test feedback sweep: a reporter comment requests a revision ──────────
  # A reporter testing the preview asks for changes by commenting. A new OWNER
  # comment (newer than the consumed-feedback high-water mark) that isn't pure
  # approval/noise rolls the card back to In Progress; the next --implement tick
  # revises on the same PR branch and it flows back to In Test. Approval stays
  # explicit (drag to Approved / email accept-signal), so a "looks good" comment
  # is treated as noise here — never a ship signal.
  if ! INTEST_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "In Test" 2>>"$LOG_FILE"); then
    # The device lane's factory-device-run label pass runs its own queries, so
    # it still runs.
    verify_device_ondemand_work
    log "WARNING: query-status-items 'In Test' failed (transient?); skipping feedback sweep this tick"
    # The Testing sweep's verify candidates still go to --browser.
    browser_write_candidates
    log "=== factory-agent --watch completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi
  INTEST_COUNT=$(echo "$INTEST_JSON" | jq 'length' 2>/dev/null || echo "0")
  [[ "$INTEST_COUNT" =~ ^[0-9]+$ ]] || INTEST_COUNT=0
  log "--watch In Test feedback sweep: $INTEST_COUNT item(s)"
  # In Test web-run candidates (ADR-0051), "intest:issue:pr:sha" words.
  # Collected in the loop and handed to --browser, which runs after --release: a
  # browser session can take 15 minutes and must delay neither this sweep nor a
  # merge. The Testing sweep's verify ones are in VERIFY_BROWSER_CANDIDATES.
  BROWSER_CANDIDATES=""

  for ((IDX=0; IDX<INTEST_COUNT; IDX++)); do
    ITEM=$(echo "$INTEST_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')
    card_opted_out "$ITEM_LABELS" >/dev/null && continue
    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"; continue
    fi

    if ! COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM"); then
      log "WARNING: fetch_issue_comments failed for #$ISSUE_NUM (feedback sweep); skipping"; continue
    fi
    ISSUE_STATE_JSON=$(node "$SCRIPT_DIR/lib/state-cli.mjs" factory:get-issue "$ISSUE_NUM" \
      --state-file "$STATE_FILE" 2>>"$LOG_FILE" || echo "{}")

    # Beta dispatch and scenario refresh are evaluated INDEPENDENTLY, each keyed
    # on its own recorded SHA. They used to be nested — dispatch happened only
    # inside the scenario hand-off — which meant a dispatch blocked by a
    # transient condition (low disk, a knob still off, an unavailable build
    # root) was never retried: once the scenario existed for that SHA, the
    # hand-off never ran again and no build was ever produced for the card.
    # Splitting them lets the blocked half retry on any later tick while the
    # already-written scenario stays put. (Observed for #463: the disk guard
    # skipped both lanes, the scenario was written, and freeing disk changed
    # nothing until the state key was cleared by hand.)
    SCENARIO_SHA=$(echo "$ISSUE_STATE_JSON" | jq -r '.intestCommentSha // ""' 2>/dev/null || echo "")
    INTEST_PR_OBJ=$(find_prior_pr "$ISSUE_NUM")
    if [[ -n "$INTEST_PR_OBJ" && "$INTEST_PR_OBJ" != "null" ]]; then
      INTEST_PR_NUM=$(echo "$INTEST_PR_OBJ" | jq -r '.number')
      INTEST_PR_VIEW=$(gh pr view "$INTEST_PR_NUM" --repo JakubAnderwald/drafto \
        --json statusCheckRollup,comments,headRefOid,mergeable,labels 2>>"$LOG_FILE" || echo "")
      INTEST_HEAD_SHA=$(echo "${INTEST_PR_VIEW:-}" | jq -r '.headRefOid // ""' 2>/dev/null || echo "")
      if [[ -n "$INTEST_HEAD_SHA" ]]; then
        INTEST_FILES=$(gh pr diff "$INTEST_PR_NUM" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE" || echo "")
        INTEST_PLATS=$(printf '%s\n' "$INTEST_FILES" | node "$SCRIPT_DIR/lib/dispatch-release.mjs" derive-platforms --diff-file - 2>>"$LOG_FILE" || echo '{}')

        # Is this card about to roll back to In Progress on the reporter's
        # feedback? If so, spend nothing on it: dispatching a 40-minute native
        # build for a commit that is about to be superseded burns a build number
        # and a build slot for nothing. (The rollback itself still happens below,
        # from the same comment set.)
        INTEST_HWM=$(echo "$ISSUE_STATE_JSON" | jq -r '.lastFeedbackAt // ""' 2>/dev/null || echo "")
        INTEST_PENDING_FEEDBACK=0
        if has_actionable_feedback "$COMMENTS_JSON" "$INTEST_HWM" "$ISSUE_NUM"; then
          INTEST_PENDING_FEEDBACK=1
        fi

        # Main moved under the PR and it no longer merges (ADR-0061): don't ask
        # anyone to approve, or build a beta of, a head that has to change.
        # Back to In Review, where --watch merges main in; the card returns with
        # a fresh preview and scenario. Pending feedback goes first: the revision
        # runs as usual and the conflict is resolved once it reaches In Review,
        # so the reporter's comments are never dropped.
        if [[ "$INTEST_PENDING_FEEDBACK" -eq 0 ]] \
            && [[ "$(echo "${INTEST_PR_VIEW:-}" | jq -r '.mergeable // ""' 2>/dev/null)" == "CONFLICTING" ]]; then
          verify_device_stop "$ISSUE_NUM" "$INTEST_HEAD_SHA" conflict || true
          conflict_handback "$ITEM_ID" "$ISSUE_NUM" "$INTEST_PR_NUM" "$INTEST_HEAD_SHA" "In Test" || true
          continue
        fi

        # Migration approval (ADR-0078): the label covers the migration SQL it
        # was first seen with. Checked here as well as in --release, so a label
        # added while the card is in In Test is tied to the SQL you tested, and
        # one that SQL edited since voided comes off before you drag the card
        # to Approved. Reuses the PR view and the diff fetched above (a failed
        # diff reads as no migrations, so it changes nothing); a view without
        # labels skips it, rather than reading as a removed label.
        if INTEST_PR_LABELS=$(jq -er '.labels | map(.name) | join(",")' <<<"${INTEST_PR_VIEW:-}" 2>/dev/null); then
          migration_approval_vouch "$ISSUE_NUM" "$INTEST_PR_NUM" "$INTEST_HEAD_SHA" \
            "$INTEST_PR_LABELS" "$INTEST_FILES"
        fi

        # Learn how previously-dispatched lanes ended BEFORE deciding what to
        # dispatch: a lane that failed is dropped from the confirmed set here,
        # which is what lets the dispatch below pick it up again.
        intest_check_lane_outcomes "$ISSUE_NUM" "$INTEST_HEAD_SHA" "$INTEST_PR_NUM" || true

        # Dispatch is idempotent per lane (intestBetaSha + intestBetaLanes), so
        # calling it every tick costs one state read and re-fires only for lanes
        # that are missing, were gated off, or have just been re-armed.
        if [[ "$INTEST_PENDING_FEEDBACK" -eq 1 ]]; then
          log "Issue #$ISSUE_NUM: actionable feedback pending; not dispatching a beta for a commit about to be superseded"
          INTEST_BETA='{"dispatched":[],"skipped":[],"manualCommands":[]}'
        else
          INTEST_BETA=$(intest_dispatch_betas "$ISSUE_NUM" "$INTEST_PR_NUM" "$INTEST_HEAD_SHA" "$INTEST_PLATS" 2>>"$LOG_FILE" \
            || echo '{"dispatched":[],"skipped":[],"manualCommands":[]}')
        fi
        [[ -n "$INTEST_BETA" ]] || INTEST_BETA='{"dispatched":[],"skipped":[],"manualCommands":[]}'

        if [[ "$INTEST_HEAD_SHA" != "$SCENARIO_SHA" ]]; then
          log "Issue #$ISSUE_NUM: In Test with no current scenario (have '${SCENARIO_SHA:-none}', head $INTEST_HEAD_SHA); writing one"
          INTEST_PREVIEW=$(pr_preview_url "${INTEST_PR_VIEW:-}")
          # Rebuild the CodeRabbit coverage note from state for this exact head
          # (ADR-0036): the promotion's CR_NOTE lived only in its own tick, and a
          # re-write without it would hide that the commit had no CodeRabbit review.
          INTEST_CR_NOTE=""
          if [[ "${FACTORY_CR_CLI:-0}" == "1" ]]; then
            INTEST_CR_NOTE=$(cr_coverage_note "$ISSUE_NUM" "$INTEST_HEAD_SHA")
          fi
          # A commit verified in Testing keeps the platforms its scenario had
          # there (packages/shared/ counts as web, ADR-0053 5C); the betas and
          # the In Test browser candidate below keep INTEST_PLATS.
          INTEST_SCEN_PLATS=$(scenario_platforms "$ISSUE_NUM" "$INTEST_HEAD_SHA" "$INTEST_FILES" "$INTEST_PLATS")
          intest_handoff "$ISSUE_NUM" "$INTEST_PR_NUM" "$INTEST_PR_OBJ" "$INTEST_PREVIEW" \
            "$(pr_failing_advisory "${INTEST_PR_VIEW:-}")" "$INTEST_HEAD_SHA" "$INTEST_FILES" "$INTEST_SCEN_PLATS" \
            "$INTEST_BETA" "$INTEST_CR_NOTE" || true
          # The scenario we just posted carries a drafto-factory marker, so
          # owner_comments_since ignores it — it can never look like feedback.
          COMMENTS_JSON=$(fetch_issue_comments "$ISSUE_NUM" 2>>"$LOG_FILE" || echo "$COMMENTS_JSON")
        fi

        # A verification report the Testing promotion composed but couldn't
        # post (ADR-0053). Inert for a card that never went through Testing:
        # only a report already on disk for this exact head is retried.
        verify_report_retry "$ISSUE_NUM" "$INTEST_HEAD_SHA" "$ISSUE_STATE_JSON" || true

        # A web change with no revision pending is a browser-run candidate;
        # browser_run makes the per-SHA checks when its turn comes, and skips a
        # head the Testing column's verify lane already reported on.
        if browser_kind_enabled intest && [[ "$INTEST_PENDING_FEEDBACK" -eq 0 ]] \
            && [[ "$(echo "$INTEST_PLATS" | jq -r '.web // false' 2>/dev/null)" == "true" ]]; then
          BROWSER_CANDIDATES="${BROWSER_CANDIDATES:+$BROWSER_CANDIDATES }intest:$ISSUE_NUM:$INTEST_PR_NUM:$INTEST_HEAD_SHA"
        fi
      fi
    fi

    HWM=$(echo "$ISSUE_STATE_JSON" | jq -r '.lastFeedbackAt // ""' 2>/dev/null || echo "")
    if [[ -z "$HWM" || "$HWM" == "null" ]]; then
      # No baseline yet (e.g. a card that reached In Test before this feature).
      # Establish it now so only comments posted AFTER this count as feedback.
      log "Issue #$ISSUE_NUM: establishing In Test feedback baseline"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" \
          lastFeedbackAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi

    NEW_COMMENTS=$(owner_comments_since "$COMMENTS_JSON" "$HWM" "$ISSUE_NUM")
    NEW_COUNT=$(echo "$NEW_COMMENTS" | jq 'length' 2>/dev/null || echo "0")
    [[ "$NEW_COUNT" =~ ^[0-9]+$ ]] || NEW_COUNT=0
    [[ "$NEW_COUNT" -eq 0 ]] && continue

    # Actionable = at least one non-noise comment among the new ones.
    ACTIONABLE=0
    for ((CIDX=0; CIDX<NEW_COUNT; CIDX++)); do
      CBODY=$(echo "$NEW_COMMENTS" | jq -r ".[${CIDX}].body")
      if ! is_noise_comment "$CBODY"; then ACTIONABLE=1; break; fi
    done
    NEWEST=$(echo "$NEW_COMMENTS" | jq -r 'sort_by(.createdAt) | .[-1].createdAt')

    if [[ "$ACTIONABLE" -eq 0 ]]; then
      # Only approval/thanks since the preview: advance the mark so we don't
      # re-scan them; leave the card in In Test for the operator to approve.
      log "Issue #$ISSUE_NUM: only non-actionable comments on In Test; advancing feedback mark"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" \
          lastFeedbackAt "$NEWEST" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi

    log "Issue #$ISSUE_NUM: new feedback on In Test card → returning to In Progress for revision"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: would move #$ISSUE_NUM In Test → In Progress (revision)"; continue
    fi
    # Do NOT advance lastFeedbackAt here — the next --implement tick consumes the
    # comments and advances the mark, so the feedback actually reaches the
    # implementer. Reset attempts so the revision gets a fresh budget.
    # A device run for this card (ADR-0106) is the factory's to stop, so it is
    # retried if the card comes back on the same commit, not read as a drag.
    verify_device_stop "$ISSUE_NUM" "" feedback || true
    transition_status "$ITEM_ID" "$ISSUE_NUM" "In Progress" || true
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:reset-attempts "$ISSUE_NUM" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
      --body "🏭 **Revising — picking up your feedback.**

A code change goes onto the open PR's branch and comes back through In Review \
to In Test with the preview redeployed. Each comment that asks for something \
gets its own reply here, saying what changed or answering it. (To ship as-is \
instead, drag the card to **Approved**.)

<!-- drafto-factory-revising -->" >>"$LOG_FILE" 2>&1 || true
  done

  # ── The device lane on In Test cards (ADR-0106 decision 7) ──
  # After the feedback sweep, so a card it just rolled back has left In Test.
  # The factory-device-run label on a Testing or In Test card: run the device
  # lane on its head now (never moves a card). A Testing round's own run never
  # carries on into In Test (ADR-0113), so this is the only In Test start.
  verify_device_ondemand_work

  browser_write_candidates

  log "=== factory-agent --watch completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── --browser mode (Phase B+, ADR-0051) ─────────────────────────────────────
# The web runs in Chrome. --watch found the candidates; this runs at most one of
# them, after --release in the loop, so a 15-minute Chrome session never holds
# up a merge. The Testing column's verify candidates go first (ADR-0053): a card
# there waits on its browser lane, while an In Test card only waits for a
# report. Each candidate is re-checked against its own column (Testing for
# verify, In Test for intest: a card dragged out since --watch ran is skipped),
# and browser_run re-checks every per-SHA condition itself.
if [[ "$MODE_BROWSER" -eq 1 && "$USAGE_READOUT" -eq 1 ]]; then
  usage_readout_run || true
  log "=== factory-agent --usage-readout completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi
if [[ "$MODE_BROWSER" -eq 1 ]]; then
  if ! browser_kind_enabled verify && ! browser_kind_enabled intest && ! plan_probe_enabled; then
    log "Browser runner off (FACTORY_BROWSER=$FACTORY_BROWSER, kinds='$FACTORY_BROWSER_KINDS'); nothing to do"
    log "=== factory-agent --browser completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi
  BROWSER_LIST=""
  # A list older than two ticks came from a --watch that didn't finish since:
  # ignore it rather than act on a board that has moved on. Verify lines first,
  # whatever order the file has them in. A bare "<issue>:<pr>:<sha>" line, the
  # format before ADR-0053, is read as intest.
  if [[ -s "$BROWSER_CANDIDATES_FILE" ]] && \
      [[ -z "$(find "$BROWSER_CANDIDATES_FILE" -mmin +10 2>/dev/null)" ]]; then
    BROWSER_LIST=$( { grep -E '^verify:[0-9]+:[0-9]+:[0-9a-f]{40}$' "$BROWSER_CANDIDATES_FILE"
      grep -E '^(intest:)?[0-9]+:[0-9]+:[0-9a-f]{40}$' "$BROWSER_CANDIDATES_FILE"; } 2>/dev/null || true)
  fi
  # Plan-stage probes come from the state, not the candidates file (--watch
  # never looks at Plan Review), and go last: finishing work comes first.
  # "plan:<issue>:0:<probe sha>", the same shape as the others.
  if plan_probe_enabled; then
    BROWSER_PLAN_LIST=$(plan_probe candidates \
      | jq -r '.[] | "plan:\(.issue):0:\(.sha)"' 2>/dev/null \
      | grep -E '^plan:[0-9]+:0:[0-9a-f]{40}$' || true)
    if [[ -n "$BROWSER_PLAN_LIST" ]]; then
      BROWSER_LIST="${BROWSER_LIST:+$BROWSER_LIST
}$BROWSER_PLAN_LIST"
    fi
  fi
  if [[ -z "$BROWSER_LIST" ]]; then
    log "--browser: no browser-run candidates this tick"
    log "=== factory-agent --browser completed in $(( $(date +%s) - START_TIME ))s ==="
    exit 0
  fi
  # Each column's board items, read once per run on first need ("!" = the
  # query failed: that column's candidates wait for the next tick).
  BROWSER_TESTING_JSON=""
  BROWSER_INTEST_JSON=""
  BROWSER_PLANREVIEW_JSON=""
  # Set by browser_run when the preflight fails: later candidates reuse it.
  BROWSER_PREFLIGHT_FAILED=""
  for BROWSER_CAND in $BROWSER_LIST; do
    case "$BROWSER_CAND" in
      verify:*) BROWSER_KIND=verify; BROWSER_COLUMN="Testing"; BROWSER_CAND="${BROWSER_CAND#verify:}" ;;
      plan:*) BROWSER_KIND=plan; BROWSER_COLUMN="Plan Review"; BROWSER_CAND="${BROWSER_CAND#plan:}" ;;
      *) BROWSER_KIND=intest; BROWSER_COLUMN="In Test"; BROWSER_CAND="${BROWSER_CAND#intest:}" ;;
    esac
    BROWSER_ISSUE="${BROWSER_CAND%%:*}"
    if ! browser_kind_enabled "$BROWSER_KIND"; then
      log "Issue #$BROWSER_ISSUE: the browser runner's $BROWSER_KIND kind is off; skipping its browser run"
      continue
    fi
    if [[ "$BROWSER_KIND" == verify ]]; then
      if [[ -z "$BROWSER_TESTING_JSON" ]]; then
        BROWSER_TESTING_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
          --status "Testing" 2>>"$LOG_FILE") || BROWSER_TESTING_JSON="!"
        [[ -n "$BROWSER_TESTING_JSON" ]] || BROWSER_TESTING_JSON="!"
      fi
      BROWSER_COLUMN_JSON="$BROWSER_TESTING_JSON"
    elif [[ "$BROWSER_KIND" == plan ]]; then
      if [[ -z "$BROWSER_PLANREVIEW_JSON" ]]; then
        BROWSER_PLANREVIEW_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
          --status "Plan Review" 2>>"$LOG_FILE") || BROWSER_PLANREVIEW_JSON="!"
        [[ -n "$BROWSER_PLANREVIEW_JSON" ]] || BROWSER_PLANREVIEW_JSON="!"
      fi
      BROWSER_COLUMN_JSON="$BROWSER_PLANREVIEW_JSON"
    else
      if [[ -z "$BROWSER_INTEST_JSON" ]]; then
        BROWSER_INTEST_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
          --status "In Test" 2>>"$LOG_FILE") || BROWSER_INTEST_JSON="!"
        [[ -n "$BROWSER_INTEST_JSON" ]] || BROWSER_INTEST_JSON="!"
      fi
      BROWSER_COLUMN_JSON="$BROWSER_INTEST_JSON"
    fi
    if [[ "$BROWSER_COLUMN_JSON" == "!" ]]; then
      log "WARNING: query-status-items '$BROWSER_COLUMN' failed (transient?); #$BROWSER_ISSUE's browser run waits for the next tick"
      continue
    fi
    # Still in its column, and not paused or support-owned since --watch looked.
    if [[ "$(echo "$BROWSER_COLUMN_JSON" | jq --argjson n "$BROWSER_ISSUE" \
        '[.[] | select(.issueNumber == $n)
              | select(((.labels // []) | index("factory-pause")) == null)
              | select(((.labels // []) | index("driver:interactive")) == null)
              | select(((.labels // []) | index("release-train")) == null)
              | select(((.labels // []) | index("support")) == null)] | length' 2>/dev/null)" != "1" ]]; then
      log "Issue #$BROWSER_ISSUE: no longer a $BROWSER_COLUMN candidate; skipping its browser run"
      continue
    fi
    BROWSER_RC=0
    if [[ "$BROWSER_KIND" == plan ]]; then
      plan_probe_browser_run "$BROWSER_ISSUE" "${BROWSER_CAND##*:}" || BROWSER_RC=$?
    else
      browser_run "$BROWSER_KIND" "$BROWSER_ISSUE" "$(echo "$BROWSER_CAND" | cut -d: -f2)" \
        "${BROWSER_CAND##*:}" || BROWSER_RC=$?
    fi
    [[ "$BROWSER_RC" -eq 1 ]] || break
  done
  log "=== factory-agent --browser completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── Release train hooks for --release ───────────────────────────────────────
# With FACTORY_TRAIN=1 a merged card waits in On Beta for the release train
# (scripts/release-train.sh) instead of going to Released, and --release
# dispatches no Phase D betas for it: the train builds its candidates from
# main. Every other value leaves --release exactly as it was.

# release_train_column_check — sets RELEASE_TRAIN_COLUMN for this tick: "off"
# (FACTORY_TRAIN isn't 1: today's path, Released and the Phase D betas), "on"
# (merged cards go to On Beta), "missing" (the train is on but the board has no
# On Beta option) or "unknown" (the train is on but the board lookup failed).
# On "missing" and "unknown" the caller merges nothing this tick rather than
# send a card past the train. With the train off it makes no call at all. Never call it from a command substitution: the
# result is a global.
RELEASE_TRAIN_COLUMN="off"
release_train_column_check() {
  local out present
  RELEASE_TRAIN_COLUMN="off"
  [[ "$FACTORY_TRAIN" == "1" ]] || return 0
  # has-status-option exits 1 when the option is absent AND when the lookup
  # fails; only its JSON tells the two apart.
  out=$(node "$SCRIPT_DIR/lib/factory-project.mjs" has-status-option --name "On Beta" \
    2>>"$LOG_FILE") || true
  present=$(echo "$out" | jq -r 'if type == "object" and has("present") then (.present | tostring) else "" end' \
    2>/dev/null || echo "")
  case "$present" in
    true) RELEASE_TRAIN_COLUMN="on" ;;
    false)
      RELEASE_TRAIN_COLUMN="missing"
      log "WARNING: FACTORY_TRAIN=1 but the board has no On Beta column; merging nothing until it exists (run scripts/setup-factory-board.sh, runbook: Release train), or set FACTORY_TRAIN=0" ;;
    *)
      RELEASE_TRAIN_COLUMN="unknown"
      log "WARNING: FACTORY_TRAIN=1 but the board's On Beta column couldn't be looked up (transient?)" ;;
  esac
  return 0
}

# release_train_open_issue — prints the open Release issue's number from the
# train's state file when a merged card would still ship with it (the train
# isn't approved or releasing yet), or nothing.
release_train_open_issue() {
  [[ -f "$RELEASE_TRAIN_STATE_FILE" ]] || return 0
  jq -r '(.train // null) as $t
    | if $t == null or ($t.issue | type) != "number" then empty
      elif ($t.approval // null) != null or $t.state == "releasing" then empty
      else ($t.issue | tostring) end' "$RELEASE_TRAIN_STATE_FILE" 2>/dev/null || true
}

# card_has_app_change <files> — succeeds unless <files> (newline-separated, as
# `gh pr diff --name-only` prints them) is non-empty and changes nothing the
# release train ships (release-train.mjs card-scope, the train's own rule;
# ADR-0116). Fails safe: an empty list or a classifier error counts as an app
# change, so the card takes the On Beta path.
card_has_app_change() {
  local files="$1" out
  [[ -n "${files//[[:space:]]/}" ]] || return 0
  out=$(printf '%s\n' "$files" | node "$SCRIPT_DIR/lib/release-train.mjs" card-scope --files-file - 2>>"$LOG_FILE") || return 0
  [[ "$(jq -r '.appChange' <<<"$out" 2>/dev/null || true)" == "false" ]] && return 1
  return 0
}

# release_train_finish_merged <item-id> <issue> <pr> — the train's twin of the
# "already merged; finishing Released transition" step: a prior tick merged the
# PR but couldn't move the card, or the PR merged out of band. A PR with no app
# changes finishes in Released, as a fresh merge would (ADR-0116).
release_train_finish_merged() {
  local item_id="$1" issue_num="$2" pr_num="${3:-}" files="" target="On Beta"
  if [[ -n "$pr_num" ]]; then
    files=$(gh pr diff "$pr_num" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE" || true)
    card_has_app_change "$files" || target="Released"
  fi
  if [[ "$target" == "Released" ]]; then
    log "Issue #$issue_num: PR already merged, with no app changes; finishing in Released (it skips the release train)"
  else
    log "Issue #$issue_num: PR already merged; finishing the On Beta transition (release train)"
  fi
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  transition_status "$item_id" "$issue_num" "$target" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  release_slot_and_worktree "$issue_num" "MERGED"
}

# release_train_after_merge <item-id> <issue> <pr> <merge-sha> — after a fresh
# squash-merge with the train on: On Beta, teardown, the head branch deleted
# and the merged comment. No Phase D dispatch, and no word of Vercel deploying
# production: web ships with the train too. The comment keeps the
# drafto-factory-released marker, so whatever reads it still finds it.
release_train_after_merge() {
  local item_id="$1" issue_num="$2" pr_num="$3" merge_sha="$4" train_issue train_note
  transition_status "$item_id" "$issue_num" "On Beta" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  release_slot_and_worktree "$issue_num" "MERGED"
  gh api --method DELETE "repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-$issue_num" >>"$LOG_FILE" 2>&1 || true
  train_issue=$(release_train_open_issue)
  if [[ "$train_issue" =~ ^[0-9]+$ ]]; then
    train_note="with the release train (#$train_issue)"
  else
    train_note="with the next release train"
  fi
  log "Issue #$issue_num: on beta; it ships $train_note"
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "🏭 **Merged — on beta.**

PR #$pr_num is squash-merged into \`main\`${merge_sha:+ (\`${merge_sha:0:12}\`)}. All review threads were answered \
and resolved before merge. It ships to production $train_note: you'll get a \"Now live\" note per platform.

<!-- drafto-factory-released -->" >>"$LOG_FILE" 2>&1 || true
}

# release_train_infra_merged <item-id> <issue> <pr> <merge-sha> — after a fresh
# squash-merge, with the train on, of a PR that changes no app (scripts/, docs,
# CI: card_has_app_change): straight to Released, as with the train off but
# with no betas and no word of Vercel. There is nothing for a train to build or
# ship, and the factory runs the change from main on its next tick (ADR-0116).
release_train_infra_merged() {
  local item_id="$1" issue_num="$2" pr_num="$3" merge_sha="$4"
  transition_status "$item_id" "$issue_num" "Released" || true
  node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$issue_num" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
  release_slot_and_worktree "$issue_num" "MERGED"
  gh api --method DELETE "repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-$issue_num" >>"$LOG_FILE" 2>&1 || true
  log "Issue #$issue_num: no app changes; Released without the release train"
  gh issue comment "$issue_num" --repo JakubAnderwald/drafto \
    --body "🏭 **Merged + released.**

PR #$pr_num is squash-merged into \`main\`${merge_sha:+ (\`${merge_sha:0:12}\`)}. All review threads were answered \
and resolved before merge. It changes no app code, so it skips the release train: there is \
nothing to build or ship, and the change is live on \`main\`.

<!-- drafto-factory-released -->" >>"$LOG_FILE" 2>&1 || true
}

# ── --release mode (Phase B+) ───────────────────────────────────────────────
# Approved → Released. For each card a human (or an allowlisted reporter) has
# dragged to Approved: confirm the open factory PR is green + mergeable, enforce
# the migration gate (supabase/migrations/** requires the migration-approved
# label), squash-merge via the GitHub API (gh pr merge --delete-branch is broken
# in worktrees — CLAUDE.md), advance the card to Released, and release the slot +
# worktree. Vercel auto-deploys main → prod for web. Beta-channel dispatch
# (iOS/Android/macOS) is a Phase D concern and is NOT done here. With the
# release train on (FACTORY_TRAIN=1) a merged card goes to On Beta instead,
# with no Phase D betas: scripts/release-train.sh ships it. With the train on
# and no On Beta column on the board, nothing merges.
# A release-train-labelled issue (a Release issue) is never merged here:
# card_opted_out skips it, because on it Approved means production approval.
#
# The Approved drag is the human merge-authorisation gate (ADR-0026); --release
# only ever acts on a card a human already moved. Anything that can't merge
# cleanly (missing migration approval, no PR, CI that couldn't run) is left in
# Approved for the operator. The three exceptions need a code change, so they
# hand the card back to In Review for the fix loop and re-require the Approved
# drag: a conflict with main (ADR-0061), a genuinely red required check, and an
# unresolved review thread.
# PHASE is guaranteed != "A" here (Phase A --release no-op'd at the gate above).
if [[ "$MODE_RELEASE" -eq 1 ]]; then
  if ! APPROVED_JSON=$(node "$SCRIPT_DIR/lib/factory-project.mjs" query-status-items \
      --status "Approved" 2>>"$LOG_FILE"); then
    log "WARNING: query-status-items Approved failed (transient?); skipping --release this tick"
    exit 0
  fi
  APPROVED_COUNT=$(echo "$APPROVED_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$APPROVED_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric APPROVED_COUNT='$APPROVED_COUNT'"; exit 1
  fi
  log "--release (phase=$PHASE): $APPROVED_COUNT Approved item(s)"

  # Collect a CodeRabbit CLI review that finished since the last tick BEFORE
  # any merge (ADR-0036, ADR-0068). A card can reach Approved with its run
  # still going (it was promoted at the hold cap). --release runs before
  # --watch in the loop, so without this the PR could merge first and
  # housekeeping would then discard the findings for a closed PR. Posted here,
  # they are open threads that the unresolved-thread check below refuses to
  # merge past. Housekeeping only collects; it never starts a run.
  if [[ "$APPROVED_COUNT" -gt 0 ]]; then cr_cli_housekeeping; fi

  # Branch-protection required status contexts (fetched once). The CI gate below
  # requires every one of these to be SUCCESS before merging, so an empty/partial
  # check rollup can't masquerade as green. Falls back to "[]" (any-success) if
  # protection isn't readable.
  fetch_required_contexts
  log "--release: required CI contexts: $(echo "$REQUIRED_CONTEXTS_JSON" | jq -c . 2>/dev/null || echo '[]')"
  # Cards a detached implement run still holds (ADR-0085) don't merge until
  # --implement has collected the run; unreadable, none merges this tick.
  if [[ "$APPROVED_COUNT" -gt 0 ]]; then implement_lane_held_issues || true; fi
  # Release train (FACTORY_TRAIN=1): does a merged card go to On Beta? Off, this
  # is a no-op and every card takes the path below unchanged. A missing On Beta
  # column or a lookup that failed merges nothing: a card sent to Released would
  # miss the train.
  if [[ "$APPROVED_COUNT" -gt 0 ]]; then
    release_train_column_check
    if [[ "$RELEASE_TRAIN_COLUMN" == "unknown" || "$RELEASE_TRAIN_COLUMN" == "missing" ]]; then
      log "WARNING: release train on, On Beta column $RELEASE_TRAIN_COLUMN; skipping --release this tick"
      log "=== factory-agent --release completed in $(( $(date +%s) - START_TIME ))s ==="
      exit 0
    fi
  fi

  for ((IDX=0; IDX<APPROVED_COUNT; IDX++)); do
    ITEM=$(echo "$APPROVED_JSON" | jq ".[${IDX}]")
    ITEM_ID=$(echo "$ITEM" | jq -r '.itemId')
    ISSUE_NUM=$(echo "$ITEM" | jq -r '.issueNumber')
    ITEM_LABELS=$(echo "$ITEM" | jq -r '.labels // [] | join(",")')
    if CARD_OPT_OUT=$(card_opted_out "$ITEM_LABELS"); then
      log "Issue #$ISSUE_NUM: skipping ($CARD_OPT_OUT)"; continue
    fi

    if [[ ",$ITEM_LABELS," == *",support,"* ]]; then
      log "Issue #$ISSUE_NUM: skipping (support label — nightly-support.sh owns these)"; continue
    fi

    if [[ "$IMPLEMENT_LIVE_KNOWN" -eq 0 ]]; then
      log "Issue #$ISSUE_NUM: the detached implement runs couldn't be read; not merging this tick"; continue
    fi
    if implement_lane_holds "$ISSUE_NUM"; then
      log "Issue #$ISSUE_NUM: Approved, but a detached implement run is still running or uncollected; not merging this tick"; continue
    fi

    PR_OBJ=$(find_prior_pr "$ISSUE_NUM")
    if [[ -z "$PR_OBJ" || "$PR_OBJ" == "null" ]]; then
      log "Issue #$ISSUE_NUM: Approved but no factory PR found; leaving for the operator"
      continue
    fi
    PR_NUM=$(echo "$PR_OBJ" | jq -r '.number')
    PR_STATE=$(echo "$PR_OBJ" | jq -r '.state')

    # Idempotency: a prior tick may have merged the PR but failed to advance the
    # card (e.g. a transient board-write error). Never re-merge — just finish the
    # Released transition + teardown. With the train on, a merged card falls
    # through to the fresh PR_VIEW below, which checks the PR merged into main
    # before the card goes to On Beta.
    if [[ "$PR_STATE" == "MERGED" && "$RELEASE_TRAIN_COLUMN" != "on" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM already merged; finishing Released transition"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Released" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        release_slot_and_worktree "$ISSUE_NUM" "MERGED"
      fi
      continue
    fi
    if [[ "$PR_STATE" == "CLOSED" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM is closed (unmerged); leaving for the operator"
      continue
    fi

    # Fresh PR snapshot: CI rollup, mergeability, branch-protection merge state,
    # draft/base, and labels. (Changed files come from `gh pr diff --name-only`
    # below — unlike `--json files`, it is NOT capped at 100 files, so a migration
    # sorting past file #100 can't slip through the gate.)
    PR_VIEW=$(gh pr view "$PR_NUM" --repo JakubAnderwald/drafto \
      --json state,mergeable,mergeStateStatus,isDraft,baseRefName,statusCheckRollup,labels,headRefOid 2>>"$LOG_FILE" || echo "")
    if [[ -z "$PR_VIEW" ]]; then
      log "WARNING: gh pr view #$PR_NUM failed (transient?); skipping this tick"; continue
    fi

    # TOCTOU: the PR may have merged/closed out-of-band between find_prior_pr and
    # now (a human clicking Merge, or a prior tick racing). Trust the fresh state.
    PR_VIEW_STATE=$(echo "$PR_VIEW" | jq -r '.state // ""')
    if [[ "$PR_VIEW_STATE" == "MERGED" ]]; then
      if [[ "$RELEASE_TRAIN_COLUMN" == "on" ]]; then
        # On Beta is what the train ships from main: a PR merged into another
        # branch would be listed on a Release issue for a change no build has.
        MERGED_BASE=$(echo "$PR_VIEW" | jq -r '.baseRefName // ""')
        if [[ "$MERGED_BASE" != "main" ]]; then
          log "Issue #$ISSUE_NUM: PR #$PR_NUM was merged into '$MERGED_BASE', not main; leaving it in Approved until the change is on main"; continue
        fi
        release_train_finish_merged "$ITEM_ID" "$ISSUE_NUM" "$PR_NUM"; continue
      fi
      log "Issue #$ISSUE_NUM: PR #$PR_NUM merged out-of-band; finishing Released transition"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        transition_status "$ITEM_ID" "$ISSUE_NUM" "Released" || true
        node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
        release_slot_and_worktree "$ISSUE_NUM" "MERGED"
      fi
      continue
    fi
    if [[ "$PR_VIEW_STATE" == "CLOSED" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM closed (unmerged); leaving for the operator"; continue
    fi

    # Never merge a draft or a PR that doesn't target main.
    if [[ "$(echo "$PR_VIEW" | jq -r '.isDraft // false')" == "true" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM is a draft; leaving for the operator"; continue
    fi
    PR_BASE=$(echo "$PR_VIEW" | jq -r '.baseRefName // ""')
    if [[ "$PR_BASE" != "main" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM targets '$PR_BASE', not main; refusing to merge"; continue
    fi

    # Changed files (uncapped) for the migration + parity gates.
    if ! DIFF_FILES=$(gh pr diff "$PR_NUM" --repo JakubAnderwald/drafto --name-only 2>>"$LOG_FILE"); then
      log "WARNING: gh pr diff #$PR_NUM failed (transient?); skipping this tick"; continue
    fi
    PR_LABELS=$(echo "$PR_VIEW" | jq -r '(.labels // []) | map(.name) | join(",")')
    # With the train on, a PR that changes no app skips On Beta (ADR-0116).
    CARD_APP_CHANGE=1
    if [[ "$RELEASE_TRAIN_COLUMN" == "on" ]] && ! card_has_app_change "$DIFF_FILES"; then
      CARD_APP_CHANGE=0
    fi

    # Migration approval (ADR-0078), right before the migration gate: the label
    # covers the migration SQL it was first seen with. One that SQL edited since
    # voided is removed here and dropped from PR_LABELS, so the gate below holds
    # the card as if it had never been added. The hash is of the head the merge
    # is pinned to (MERGE_SHA reads the same PR_VIEW).
    migration_approval_vouch "$ISSUE_NUM" "$PR_NUM" "$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')" \
      "$PR_LABELS" "$DIFF_FILES"
    PR_LABELS="$MIGRATION_APPROVAL_LABELS"

    # Migration gate — hard stop. Leave the card in Approved (a human adds the
    # label); comment once so the operator knows why it's parked.
    MIG_VIOLATION=$(migration_violation "$DIFF_FILES" "$PR_LABELS")
    if [[ -n "$MIG_VIOLATION" ]]; then
      log "Issue #$ISSUE_NUM: migration gate held PR #$PR_NUM — $MIG_VIOLATION"
      if [[ "$DRY_RUN" -eq 0 ]] && ! issue_has_marker "$ISSUE_NUM" "drafto-factory-migration-gate"; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Hold — database migration needs sign-off.**

PR #$PR_NUM changes files under \`supabase/migrations/\`, so the factory won't \
merge it until the **\`migration-approved\`** label is on the PR. Review the \
migration, add the label, and the next cycle merges automatically. The card \
stays in **Approved**.

<!-- drafto-factory-migration-gate -->" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi

    # Parity gate — re-assert phase scope at merge time (the implement-time check
    # can be stale if the diff changed). parity_violation's Phase-B clause blocks
    # any apps/mobile|desktop file at Phase B; it's a no-op for that clause at C/D.
    # Empty platforms/override args exercise only that phase-scope guard.
    PARITY_VIOLATION=$(parity_violation "" "" "$DIFF_FILES")
    if [[ -n "$PARITY_VIOLATION" ]]; then
      log "Issue #$ISSUE_NUM: parity gate held PR #$PR_NUM — $PARITY_VIOLATION"
      if [[ "$DRY_RUN" -eq 0 ]] && ! issue_has_marker "$ISSUE_NUM" "drafto-factory-parity-violation"; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Hold — out of phase scope.**

PR #$PR_NUM $PARITY_VIOLATION, which this phase doesn't allow. The card stays in \
**Approved**; an operator can re-scope the phase or the PR.

<!-- drafto-factory-parity-violation -->" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi

    # Conflict gate, ahead of the CI gate (ADR-0061). A conflicting head gets no
    # pull_request CI, so behind the CI gate it would wait for checks that never
    # come. Hand it back to --watch, which merges main in and resolves it; the
    # diff changes, so the Approved drag is re-required (ADR-0026).
    MERGEABLE=$(echo "$PR_VIEW" | jq -r '.mergeable // ""')
    if [[ "$MERGEABLE" == "CONFLICTING" ]]; then
      conflict_handback "$ITEM_ID" "$ISSUE_NUM" "$PR_NUM" "$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')" "Approved" || true
      continue
    fi

    # How far main is ahead of the head (the compare API), read once: the
    # renumber gate below runs only when it can matter, and the BEHIND step
    # reuses it. "" means the compare failed.
    RELEASE_HEAD=$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')
    RELEASE_BEHIND=$(pr_behind_main "$RELEASE_HEAD")

    # Migration renumber gate (ADR-0077), ahead of the CI gate: a PR whose
    # migrations main has moved past is red for migration order, and the CI gate
    # would send it back to In Review for an LLM fix pass and a second Approved
    # drag. The gate renames them mechanically and updates the branch instead,
    # and the card stays in Approved: a later tick merges it once CI is green on
    # the new head. It runs only when main is ahead of the head, or a required
    # check is failing, or the compare failed (better to check than to miss
    # one): a head that already contains main and isn't red has nothing to
    # renumber, and the gate would only fetch and plan to find that out. An
    # error holds the card for the tick (the gate retries next tick), so a
    # lookup blip can't cost a second Approved drag, but only
    # FACTORY_MAX_MIGRATION_RENUMBER_ERRORS times per head
    # (migration_renumber_error_hold). A plan that needs a person, or a spent
    # renumber budget, posts its comment and goes on to the gates below as
    # before: red CI hands the card back to In Review, where the fix loop's
    # recipe renumbers it and you approve it again.
    RELEASE_FAILING=$(pr_failing_required "$PR_VIEW")
    [[ "$RELEASE_FAILING" =~ ^[0-9]+$ ]] || RELEASE_FAILING=0
    if [[ -z "$RELEASE_BEHIND" || "$RELEASE_BEHIND" -gt 0 || "$RELEASE_FAILING" -gt 0 ]] \
        && ! migration_renumber_gate "$ISSUE_NUM" "$PR_NUM" "$RELEASE_HEAD" "Approved" "$DIFF_FILES"; then
      case "$MIGRATION_RENUMBER_RESULT" in
        renumbered) continue ;;
        error)
          if migration_renumber_error_hold "$ISSUE_NUM" "$PR_NUM" "$RELEASE_HEAD"; then continue; fi
          ;;
      esac
    fi

    # CI gate. A failing *required* check never parks the card silently (#654 sat
    # in Approved for days on checks GitHub had cancelled — ADR-0041):
    #  - never judged the code (no runner, or timed out while setting up): re-run
    #    them; once re-runs are spent,
    #    comment once and hold in Approved (a stale branch is refreshed by the
    #    BEHIND step below once green);
    #  - anything else red: comment once and hand the card back to In Review for
    #    the fix loop, re-requiring approval (the diff will change).
    # With an unknown required set the fallback counts advisory bots too, so the
    # card just waits in Approved, as before. Then every branch-protection
    # required context must be SUCCESS (ci_required_green). An empty/partial
    # rollup (checks never ran) can't pass — "no checks" is not "green". Advisory
    # non-required reds (CodeRabbit) never block the merge.
    FAILING=$(pr_failing_required "$PR_VIEW")
    [[ "$FAILING" =~ ^[0-9]+$ ]] || FAILING=0
    if [[ "$FAILING" -gt 0 ]]; then
      if [[ "${REQUIRED_CONTEXTS_JSON:-[]}" == "[]" ]]; then
        log "Issue #$ISSUE_NUM: PR #$PR_NUM has $FAILING failing check(s) and the required set is unknown; not merging (left in Approved)"
        continue
      fi
      HEAD_SHA=$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')
      if [[ -z "$HEAD_SHA" ]]; then
        log "WARNING: PR #$PR_NUM has no head SHA in the snapshot (transient?); skipping this tick"; continue
      fi
      case "$(classify_failing_required "$PR_VIEW")" in
        infra)
          recover_cancelled_ci "$ISSUE_NUM" "$PR_NUM" "$HEAD_SHA" "$PR_VIEW" "Approved"
          continue ;;
        unknown)
          log "WARNING: couldn't look up PR #$PR_NUM's cancelled jobs (transient?); not merging this tick"
          continue ;;
      esac
      log "Issue #$ISSUE_NUM: PR #$PR_NUM has $FAILING failing required check(s); not merging, handing back to In Review"
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log "DRY-RUN: would comment on #$ISSUE_NUM and move it back to In Review"; continue
      fi
      SHA12="${HEAD_SHA:0:12}"
      if ! issue_has_marker "$ISSUE_NUM" "drafto-factory-ci-red:$SHA12"; then
        RED_LIST=$(pr_failing_required_summary "$PR_VIEW" | sed 's/^/- /')
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Not merging — required CI is red on \`$SHA12\`.**

$RED_LIST

Moving the card back to **In Review** so the fix loop can repair PR #$PR_NUM. It \
comes back to In Test for your approval once CI is green again.

<!-- drafto-factory-ci-red:$SHA12 -->" >>"$LOG_FILE" 2>&1 || true
      fi
      # Same hand-back as an unresolved review thread (below): --watch is the
      # only mode that runs the fix loop and it never looks at Approved cards.
      # The comment promises the fix loop, so forget an earlier no-op record.
      transition_status "$ITEM_ID" "$ISSUE_NUM" "In Review" || true
      clear_ci_noop "$ISSUE_NUM"
      continue
    fi
    if ! ci_required_green "$PR_VIEW"; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM required checks not all green yet; waiting"
      continue
    fi

    if [[ "$MERGEABLE" != "MERGEABLE" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM mergeable=$MERGEABLE (GitHub still computing?); waiting"
      continue
    fi

    # Branch-protection merge state. With strict mode on, a PR whose checks ran
    # against an out-of-date base reports BEHIND: update it and let CI re-run, then
    # merge on a later tick once it's current — never squash a stale base into main.
    # mergeStateStatus alone isn't enough: GitHub computes it in the background
    # and reads UNKNOWN right after main moves (this mode has just merged
    # something), and an owner-token merge of that stale head bypasses strict
    # protection. So the compare API's count decides too, and UNKNOWN waits.
    # RELEASE_HEAD and RELEASE_BEHIND were read before the renumber gate.
    MERGE_STATE=$(echo "$PR_VIEW" | jq -r '.mergeStateStatus // ""')
    if [[ "$MERGE_STATE" == "BEHIND" || ( -n "$RELEASE_BEHIND" && "$RELEASE_BEHIND" -gt 0 ) ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM is behind main (mergeStateStatus=${MERGE_STATE:-unknown}, behind by ${RELEASE_BEHIND:-?}); updating branch (merges once CI re-runs green)"
      if [[ "$DRY_RUN" -eq 0 ]]; then
        if update_pr_branch "$PR_NUM" "$RELEASE_HEAD"; then
          # A hand-back to In Review (an open thread, red CI) can bring this
          # merge commit to --watch: it inherits the review like --watch's own
          # updates (carry_across_branch_update, ADR-0070).
          if [[ -n "$RELEASE_HEAD" ]]; then
            node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" branchUpdatedFrom \
              "$RELEASE_HEAD" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
          fi
          if ! issue_has_marker "$ISSUE_NUM" "drafto-factory-branch-updated"; then
            gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
              --body "🏭 **Updating the branch with latest \`main\`.**

PR #$PR_NUM was behind \`main\`; I've updated it so CI re-runs against the current \
base. I'll squash-merge automatically once it's green again.

<!-- drafto-factory-branch-updated -->" >>"$LOG_FILE" 2>&1 || true
          fi
        else
          log "WARNING: update-branch failed for PR #$PR_NUM (head moved, or a conflict GitHub hasn't flagged yet?); retrying next tick"
        fi
      fi
      continue
    fi
    if [[ -z "$MERGE_STATE" || "$MERGE_STATE" == "UNKNOWN" ]]; then
      log "Issue #$ISSUE_NUM: PR #$PR_NUM mergeStateStatus=${MERGE_STATE:-missing} (GitHub still computing?); waiting"
      continue
    fi

    log "Issue #$ISSUE_NUM: PR #$PR_NUM green + mergeable → squash-merging"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      log "DRY-RUN: would squash-merge PR #$PR_NUM and advance #$ISSUE_NUM to Released"; continue
    fi

    # VERIFY, don't clear. The owner-token merge bypasses the repo's
    # required_conversation_resolution rule, so this is the only thing standing
    # between an unanswered finding and main. Previously this call force-resolved
    # every thread without reading one — the rule was satisfied on paper and the
    # findings were thrown away. Now an open thread refuses the merge and hands
    # the card back to --watch, which answers and resolves it (ADR-0035).
    #
    # A failed query is NOT "no threads": fail closed and retry next tick.
    if ! OPEN_THREADS_JSON=$(fetch_review_threads "$PR_NUM"); then
      log "WARNING: review-thread query failed for PR #$PR_NUM (transient?); not merging this tick"
      continue
    fi
    OPEN_THREADS=$(echo "$OPEN_THREADS_JSON" | jq 'length' 2>/dev/null || echo "0")
    [[ "$OPEN_THREADS" =~ ^[0-9]+$ ]] || OPEN_THREADS=0
    if [[ "$OPEN_THREADS" -gt 0 ]]; then
      log "Issue #$ISSUE_NUM: $OPEN_THREADS unresolved review thread(s) on PR #$PR_NUM; refusing to merge"
      # Marker-guarded like every other hard hold in this block. Without it, a
      # transient failure of the transition below (which swallows its own error)
      # leaves the card in Approved and re-posts this comment on every tick.
      THREAD_LIST=$(echo "$OPEN_THREADS_JSON" | jq -r '.[] | "- `" + (.path // "?") + ":" + ((.line // 0)|tostring) + "`"' 2>/dev/null || echo "")
      if ! issue_has_marker "$ISSUE_NUM" "drafto-factory-threads-open"; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Not merging — $OPEN_THREADS unresolved review thread(s).**

$THREAD_LIST

Every review comment has to be answered and resolved before this ships. Moving the
card back to **In Review** so the fix loop can address each one; it will come back
to In Test for your approval once they are all answered.

<!-- drafto-factory-threads-open -->" >>"$LOG_FILE" 2>&1 || true
      fi
      # Hand the card back to --watch, which is the only mode that runs the fix
      # loop. Leaving it in Approved would strand it: --release can't answer a
      # review thread and --watch never looks at Approved cards. The operator's
      # Approved drag is re-required afterwards — the diff changed after they
      # authorised it, so the ship authorisation is genuinely stale (ADR-0026).
      transition_status "$ITEM_ID" "$ISSUE_NUM" "In Review" || true
      continue
    fi

    # Hosted-config gate (ADR-0065) — hard stop, the last check before the
    # merge, so the conflict, CI and review-thread hand-backs above still run
    # for a held card. It catches a card dragged to Approved without passing
    # the In Review check, and a hosted entry removed since then. The card
    # stays in Approved. The merge below is pinned to the SHA checked here.
    MERGE_SHA=$(echo "$PR_VIEW" | jq -r '.headRefOid // ""')
    if ! hosted_config_gate "$ISSUE_NUM" "$PR_NUM" "$MERGE_SHA" "$DIFF_FILES" "$PR_LABELS" "Approved"; then
      continue
    fi

    # Squash-merge via the API form. gh pr merge --delete-branch fails in
    # worktrees (it tries to check out main locally — CLAUDE.md gotcha); the
    # merge endpoint is a PUT, so --method PUT is required. `sha` makes GitHub
    # refuse the merge if the head moved after the gates above read it.
    MERGE_ARGS=(-f merge_method=squash)
    [[ -n "$MERGE_SHA" ]] && MERGE_ARGS+=(-f "sha=$MERGE_SHA")
    MERGE_OK=0
    if MERGE_OUT=$(gh api --method PUT "repos/JakubAnderwald/drafto/pulls/$PR_NUM/merge" \
        "${MERGE_ARGS[@]}" 2>>"$LOG_FILE"); then
      if [[ "$(echo "$MERGE_OUT" | jq -r '.merged // false')" == "true" ]]; then MERGE_OK=1; fi
    else
      # The merge may have landed even if the HTTP response was lost (network
      # drop): the endpoint commits server-side before replying. Re-check the PR
      # state before crying failure, to avoid a false "merge failed" comment.
      RECHECK_STATE=$(gh pr view "$PR_NUM" --repo JakubAnderwald/drafto --json state --jq '.state' 2>>"$LOG_FILE" || echo "")
      if [[ "$RECHECK_STATE" == "MERGED" ]]; then
        log "Issue #$ISSUE_NUM: merge response lost but PR #$PR_NUM is MERGED; finishing"
        MERGE_OK=1
        MERGE_OUT=""
      fi
    fi
    if [[ "$MERGE_OK" -ne 1 ]]; then
      log "ERROR: squash-merge of PR #$PR_NUM failed; leaving card in Approved for the operator"
      if ! issue_has_marker "$ISSUE_NUM" "drafto-factory-merge-failed"; then
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Automatic merge failed.**

The factory couldn't squash-merge PR #$PR_NUM (it was green and conflict-free, \
so this is likely a transient GitHub error or a branch-protection rule). I'll \
retry next cycle; if it keeps failing, merge it by hand. The card stays in \
**Approved**.

<!-- drafto-factory-merge-failed -->" >>"$LOG_FILE" 2>&1 || true
      fi
      continue
    fi
    MERGE_SHA=$(echo "${MERGE_OUT:-}" | jq -r '.sha // ""' 2>/dev/null || echo "")
    log "Issue #$ISSUE_NUM: PR #$PR_NUM squash-merged${MERGE_SHA:+ (${MERGE_SHA:0:12})}"

    # Release train: On Beta, no Phase D betas, the on-beta comment. A PR that
    # changes no app goes to Released instead (ADR-0116).
    if [[ "$RELEASE_TRAIN_COLUMN" == "on" ]]; then
      if [[ "$CARD_APP_CHANGE" -eq 0 ]]; then
        release_train_infra_merged "$ITEM_ID" "$ISSUE_NUM" "$PR_NUM" "$MERGE_SHA"
      else
        release_train_after_merge "$ITEM_ID" "$ISSUE_NUM" "$PR_NUM" "$MERGE_SHA"
      fi
      continue
    fi

    transition_status "$ITEM_ID" "$ISSUE_NUM" "Released" || true
    node "$SCRIPT_DIR/lib/state-cli.mjs" factory:set-issue-field "$ISSUE_NUM" lastReleaseAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1 || true
    release_slot_and_worktree "$ISSUE_NUM" "MERGED"
    # The API merge leaves the remote head branch behind; delete it (matches /merge).
    gh api --method DELETE "repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-$ISSUE_NUM" >>"$LOG_FILE" 2>&1 || true

    # Phase D: dispatch beta builds for the changed native platforms via the local
    # Fastlane lanes (the CI release workflows are non-functional — see
    # builds-and-releases.md). Fire-and-forget; the Fastlane post-hook posts the
    # "now live" notice. Dormant at Phase B/C. Marker-guarded so a re-tick (e.g.
    # if the Released transition raced) can't re-trigger a build.
    BETA_NOTE="Mobile/desktop beta builds are not dispatched at this phase."
    if [[ "$PHASE" == "D" ]] && ! issue_has_marker "$ISSUE_NUM" "drafto-factory-beta-dispatched"; then
      # The mobile lane builds from $REPO_ROOT (this checkout), so bring it up to
      # the just-merged commit first. Best-effort ff-only — never clobber local
      # state; if it can't fast-forward, log and let the operator's C→D
      # validation catch a stale build rather than forcing.
      #
      # The DESKTOP lane builds in its own dedicated root instead, prepared
      # below at the merged commit and installed like the mobile root
      # (ADR-0067). A root that can't be prepared skips the lane rather than
      # ship a build of the wrong code.
      git -C "$REPO_ROOT" fetch origin main >>"$LOG_FILE" 2>&1 \
        && git -C "$REPO_ROOT" merge --ff-only origin/main >>"$LOG_FILE" 2>&1 \
        || log "WARNING: could not fast-forward $REPO_ROOT to merged main; beta lanes may build stale code"
      DESKTOP_SKIP_NOTE=""
      DESKTOP_ROOT_FLAG=""
      DISPATCH_PLATFORMS=$(printf '%s\n' "$DIFF_FILES" | node "$SCRIPT_DIR/lib/dispatch-release.mjs" derive-platforms --diff-file - 2>>"$LOG_FILE" || echo "")
      if [[ "$(echo "$DISPATCH_PLATFORMS" | jq -r '.desktop // false' 2>/dev/null)" == "true" ]]; then
        # Prepare the dedicated desktop build root at the merged commit: a
        # disposable worktree, seeded from $REPO_ROOT and `pnpm install`ed.
        if DESKTOP_ROOT_READY=$(ensure_beta_build_root desktop "${MERGE_SHA:-origin/main}" 2>>"$LOG_FILE") && [[ -n "$DESKTOP_ROOT_READY" ]]; then
          DESKTOP_ROOT_FLAG="--desktop-root $DESKTOP_ROOT_READY"
        else
          log "Issue #$ISSUE_NUM: desktop beta build root unavailable; skipping the desktop lane"
          DESKTOP_SKIP_NOTE=" ⚠️ macOS beta skipped: the desktop build root (\`$BETA_DESKTOP_ROOT\`) could not be prepared — run \`pnpm release:beta\` by hand from a fresh worktree of main after \`pnpm install\`."
          DISPATCH_PLATFORMS=$(echo "$DISPATCH_PLATFORMS" | jq -c '.desktop = false' 2>/dev/null || echo "$DISPATCH_PLATFORMS")
        fi
      fi
      DISPATCH_CSV=$(echo "$DISPATCH_PLATFORMS" | jq -r '[to_entries[] | select(.value) | .key] | join(",")' 2>/dev/null || echo "")
      # shellcheck disable=SC2086 # DESKTOP_ROOT_FLAG is a deliberately word-split flag pair
      DISPATCH_JSON=$(node "$SCRIPT_DIR/lib/dispatch-release.mjs" dispatch --platforms "$DISPATCH_CSV" --repo-root "$REPO_ROOT" $DESKTOP_ROOT_FLAG \
        --log-dir "$LOG_DIR" --log-key "release-${MERGE_SHA:0:12}" 2>>"$LOG_FILE" || echo "")
      # Only the desktop lane builds in a shared build root here (mobile builds
      # from $REPO_ROOT), so only its lock is handed to the lane — or dropped if
      # the lane did not start, rather than held until this process exits.
      if [[ -n "$DESKTOP_ROOT_FLAG" ]]; then
        claim_beta_build_root desktop "$(echo "$DISPATCH_JSON" | jq -r '[.dispatched[]? | select(.id == "desktop") | .pid // empty][0] // empty' 2>/dev/null || echo "")"
        release_beta_build_root desktop
      fi
      DISPATCHED=$(echo "$DISPATCH_JSON" | jq -r '[.dispatched[]?.id] | join(", ")' 2>/dev/null || echo "")
      # A lane refused by its guard (e.g. the desktop root's deps are stale) OR
      # one that could not start at all is reported, never silently dropped — a
      # missing beta must be visible. `.failed` is folded in here for the same
      # reason it exists at all: an unreported non-delivery is the bug family
      # this whole change set is closing.
      SKIPPED_LANES=$(echo "$DISPATCH_JSON" | jq -r '[(.skipped[]?, .failed[]?) | .id] | join(", ")' 2>/dev/null || echo "")
      if [[ -n "$SKIPPED_LANES" ]]; then
        SKIP_REASON=$(echo "$DISPATCH_JSON" | jq -r '[(.skipped[]?, .failed[]?) | .reason] | join("; ")' 2>/dev/null || echo "")
        log "Issue #$ISSUE_NUM: beta lane(s) refused: $SKIPPED_LANES ($SKIP_REASON)"
        DESKTOP_SKIP_NOTE="$DESKTOP_SKIP_NOTE ⚠️ Beta lane(s) refused: **$SKIPPED_LANES** — $SKIP_REASON"
      fi
      if [[ -n "$DISPATCHED" ]]; then
        log "Issue #$ISSUE_NUM: dispatched beta lane(s): $DISPATCHED"
        BETA_NOTE="Dispatched beta builds for: $DISPATCHED (TestFlight / Play internal). You'll get a \"now live\" note when each build lands.$DESKTOP_SKIP_NOTE"
        gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
          --body "🏭 **Beta builds dispatching.**

Kicked off beta builds for: **$DISPATCHED**. They run as local Fastlane lanes on \
the Mac mini; a \"now live in version X\" note follows when each build is up. \
(Production store submission stays a separate manual step.)

<!-- drafto-factory-beta-dispatched -->" >>"$LOG_FILE" 2>&1 || true
      elif [[ -n "$DESKTOP_SKIP_NOTE" ]]; then
        BETA_NOTE="No beta builds were dispatched.$DESKTOP_SKIP_NOTE"
      else
        BETA_NOTE="No mobile/desktop changes — nothing to dispatch (web deploys via Vercel)."
      fi
    fi

    # The merge only happens with zero open review threads (verified above), so
    # this is a statement of fact rather than a tally of what we cleared.
    THREADS_NOTE=" All review threads were answered and resolved before merge."
    gh issue comment "$ISSUE_NUM" --repo JakubAnderwald/drafto \
      --body "🏭 **Merged + released.**

PR #$PR_NUM is squash-merged into \`main\`${MERGE_SHA:+ (\`${MERGE_SHA:0:12}\`)}.${THREADS_NOTE} Vercel \
is deploying the web app to production now. ${BETA_NOTE}

<!-- drafto-factory-released -->" >>"$LOG_FILE" 2>&1 || true
  done

  log "=== factory-agent --release completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# All reachable modes have returned above. Anything that lands here is a bug.
log "ERROR: factory-agent reached unreachable tail (mode=$MODE_NAME phase=$PHASE)"
exit 1
