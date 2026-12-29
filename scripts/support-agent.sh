#!/bin/bash
# Real-time support agent — launchd entrypoint.
#
# Phase D/E/F/G scope: auto-classify + escalate, auto-reply for high-confidence
# questions (Phase E), file GitHub issues for bug/feature (Phase F), forward
# GitHub issue comments back to the linked Zoho thread (Phase F via
# --comment-sync), and forward GitHub-issue lifecycle transitions (closed /
# reopened) to the linked Zoho thread (Phase G via --state-sync).
#
# The script polls either the Zoho Inbox (--auto-classify / --label-only /
# --dry-run) or the GitHub support-issue queue (--comment-sync /
# --state-sync), and per work unit invokes Claude with a context bundle.
# The prompt's phase gate decides what Claude may do:
#   - Phase D: label NeedsHuman / move to Spam / fire admin email.
#   - Phase E: Phase D + reply to high-confidence questions, label
#     Drafto/Support/Replied, move to Drafto/Support/Resolved, bump
#     rate-limit counters (the bash side handles the bump after Claude
#     reports `action=auto-replied`).
#   - Phase F: Phase E + `gh issue create`/`gh issue comment` for bug/feature,
#     `Drafto/Support/Issue/<n>` label, move to Resolved. Plus the
#     `--comment-sync` sweep below.
#   - Phase G: Phase F + `--state-sync` sweep that emails the customer when
#     their linked GitHub issue closes (completed / not_planned / duplicate)
#     or reopens.
#
# Modes (exactly one of --dry-run, --label-only, --auto-classify,
# --comment-sync, --state-sync):
#   --dry-run                  Build and print bundles. No Zoho mutations.
#                              Useful for golden-run testing and for
#                              eyeballing live-API output.
#   --label-only               Apply Drafto/Support/Seen to each pending
#                              thread. Live API mutation, but inert from the
#                              customer's perspective. Phase C fallback.
#   --auto-classify            Phase D+ live mode. For each pending Zoho
#                              thread, build an `inbound_thread` bundle (with
#                              humanIntervened/rate-limit flags) and invoke
#                              Claude. Claude is constrained by the prompt's
#                              phase gate (config.phase) to the actions
#                              permitted at that phase.
#   --comment-sync             Phase F+ live mode. Sweep GitHub support
#                              issues; for each, resolve its Zoho route
#                              (`github-sync.mjs issue-route`: thread id, or
#                              the inbound message id for a first-contact
#                              filing — state first, issue footer fallback),
#                              fetch comments newer than the per-issue cursor
#                              in support-state.json (filtering out the bot
#                              user), build a `github_comment_batch` bundle,
#                              and invoke Claude to forward each comment as a
#                              Zoho reply. Cursor is advanced after Claude
#                              reports `action=sync-comment`.
#   --state-sync               Phase G+ live mode. Sweep GitHub support
#                              issues; for each, compare the current
#                              {state, state_reason} against
#                              state.issues[<n>].lastKnownState. On the
#                              first run for an issue, record current state
#                              without firing (bootstrap). On subsequent
#                              runs, build a `github_state_change` bundle
#                              and hand to Claude — Claude composes the
#                              appropriate "fixed / won't-do / reopened"
#                              email and replies in-thread. lastKnownState +
#                              lastIssueStateSync are advanced after Claude
#                              reports `action=sync-state` (or noop). An
#                              issue with no Zoho route is advanced with a
#                              WARNING and Claude is not invoked.
#   --fixture <path>           (--dry-run only) Replay a captured Zoho
#                              list-pending JSON instead of hitting the
#                              live API. Refused under --label-only,
#                              --auto-classify, --comment-sync, and
#                              --state-sync because fixtures contain
#                              synthetic ids.
#
# Failure mode: if the script exits non-zero, the cleanup trap files a
# `nightly-failure`-labelled GitHub issue, mirroring the existing pattern
# in scripts/nightly-support.sh.

set -euo pipefail

# ── PATH / locale (launchd provides minimal env) ────────────────────────────
export PATH="$HOME/.local/bin:$PATH"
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
# Single source of truth for the wall-time cap on each `claude -p` invocation.
# scripts/lib/run-claude.mjs reads this from the env (defaulting to 180s if
# unset there too — see DEFAULT_TIMEOUT_SEC). Defining it here and exporting
# means (a) the bash log lines below use the same value the wrapper actually
# enforces, and (b) operators can override per-launchd-job by editing the
# plist's EnvironmentVariables block.
export CLAUDE_CALL_TIMEOUT_SEC="${CLAUDE_CALL_TIMEOUT_SEC:-180}"

# ── Args ────────────────────────────────────────────────────────────────────
ORIG_ARGS=("$@")
DRY_RUN=0
LABEL_ONLY=0
AUTO_CLASSIFY=0
COMMENT_SYNC=0
STATE_SYNC=0
FIXTURE=""
PHASE="D"
usage() {
  cat <<EOF
Usage: $0 (--dry-run | --label-only | --auto-classify | --comment-sync | --state-sync) [--fixture <path>] [--phase <D|E|F|G>]

Exactly one of --dry-run, --label-only, --auto-classify, --comment-sync, or --state-sync is required.

  --dry-run         Print the context bundle that Claude would receive.
                    No Zoho mutations.
  --label-only      Apply Drafto/Support/Seen to each pending thread.
                    Live API mutation only; no Claude. Phase C fallback.
  --auto-classify   Invoke Claude per pending Zoho thread. Claude is
                    constrained by scripts/support-agent-prompt.md and
                    the bundle's config.phase to the actions permitted at
                    that phase.
  --comment-sync    Phase F+. Sweep GitHub support issues, resolve each one's
                    Zoho route (thread id, or the inbound message id of a
                    first-contact filing), and forward new GitHub comments to
                    the customer. Per-issue cursor in logs/support-state.json
                    prevents re-forwarding.
  --state-sync      Phase G+. Sweep GitHub support issues, detect transitions
                    in {state, state_reason} since the per-issue
                    lastKnownState in logs/support-state.json, and email the
                    customer about closed / reopened lifecycle events.
  --fixture <path>  (--dry-run only) Replay a captured Zoho list-pending JSON.
                    Refused under --label-only / --auto-classify /
                    --comment-sync / --state-sync.
  --phase <D|...>   Override the phase advertised to Claude (default: D).
EOF
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --label-only) LABEL_ONLY=1; shift ;;
    --auto-classify) AUTO_CLASSIFY=1; shift ;;
    --comment-sync) COMMENT_SYNC=1; shift ;;
    --state-sync) STATE_SYNC=1; shift ;;
    --fixture)
      if [[ -z "${2:-}" || "${2:0:2}" == "--" ]]; then
        echo "ERROR: --fixture requires a path argument" >&2
        usage >&2
        exit 2
      fi
      FIXTURE="$2"
      shift 2
      ;;
    --phase)
      if [[ -z "${2:-}" || "${2:0:2}" == "--" ]]; then
        echo "ERROR: --phase requires a value (D|E|F|G)" >&2
        usage >&2
        exit 2
      fi
      PHASE="$2"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

MODE_COUNT=$((DRY_RUN + LABEL_ONLY + AUTO_CLASSIFY + COMMENT_SYNC + STATE_SYNC))
if [[ "$MODE_COUNT" -eq 0 ]]; then
  echo "ERROR: must specify --dry-run, --label-only, --auto-classify, --comment-sync, or --state-sync." >&2
  usage >&2
  exit 2
fi
if [[ "$MODE_COUNT" -gt 1 ]]; then
  echo "ERROR: --dry-run / --label-only / --auto-classify / --comment-sync / --state-sync are mutually exclusive." >&2
  exit 2
fi
if [[ -n "$FIXTURE" && "$DRY_RUN" -eq 0 ]]; then
  echo "ERROR: --fixture is only valid with --dry-run (synthetic ids aren't in the real mailbox/repo)." >&2
  exit 2
fi
case "$PHASE" in
  D|E|F|G) ;;
  *) echo "ERROR: --phase must be one of D, E, F, G (got '$PHASE')" >&2; exit 2 ;;
esac
if [[ "$COMMENT_SYNC" -eq 1 ]] && [[ ! "$PHASE" =~ ^[FG]$ ]]; then
  echo "ERROR: --comment-sync requires --phase F or G (got '$PHASE')" >&2
  exit 2
fi
if [[ "$STATE_SYNC" -eq 1 ]] && [[ "$PHASE" != "G" ]]; then
  echo "ERROR: --state-sync requires --phase G (got '$PHASE')" >&2
  exit 2
fi

# ── Allowlist env (single source of truth for the support pipeline) ─────────
if [[ -f "$HOME/drafto-secrets/support-env.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/drafto-secrets/support-env.sh"
fi
SUPPORT_ALLOWLIST="${SUPPORT_ALLOWLIST:-jakub@anderwald.info,joanna@anderwald.info}"
ADMIN_EMAIL="${SUPPORT_ADMIN_EMAIL:-jakub@anderwald.info}"
SUPPORT_BOT_GH_USER="${SUPPORT_BOT_GH_USER:-JakubAnderwald}"

# ── Paths, logs, lock ───────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
umask 077
LOG_DIR="$REPO_ROOT/logs/support"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/support-agent-$(date +%Y-%m-%d).log"
touch "$LOG_FILE"
chmod 600 "$LOG_FILE"
find "$LOG_DIR" -type f -name 'support-agent-*.log' -mtime +30 -delete 2>/dev/null || true

LOCK_FILE="$REPO_ROOT/logs/support-agent.lock"
# Portable PID-file lock (macOS does not ship flock). Stale locks (PID no
# longer alive) are reaped automatically.
if [[ -f "$LOCK_FILE" ]]; then
  EXISTING_PID=$(cat "$LOCK_FILE" 2>/dev/null || echo "")
  if [[ -n "$EXISTING_PID" ]] && kill -0 "$EXISTING_PID" 2>/dev/null; then
    echo "[$(date '+%H:%M:%S')] Another support-agent run is in progress (pid=$EXISTING_PID), exiting." \
      | tee -a "$LOG_FILE"
    exit 0
  fi
  rm -f "$LOCK_FILE"
fi
echo "$$" > "$LOCK_FILE"

# Per-run scratch dir for downloaded Zoho attachments. Reaped by the cleanup
# trap regardless of exit code. Lives outside REPO_ROOT so a `git status`
# during a run can't surface ephemeral binaries.
ATTACHMENTS_TMP_DIR=$(mktemp -d -t drafto-support-attachments.XXXXXX)

cd "$REPO_ROOT"

log() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG_FILE"; }

# ── Failure notification (mirrors nightly-support.sh) ───────────────────────
cleanup() {
  local exit_code=$?
  rm -f "$LOCK_FILE"
  # Reap the per-run attachments scratch dir. `rm -rf` on a tempdir we created
  # ourselves under TMPDIR is safe; do it before the failure-issue branch so
  # binaries don't linger if filing the issue itself fails.
  if [[ -n "${ATTACHMENTS_TMP_DIR:-}" && -d "$ATTACHMENTS_TMP_DIR" ]]; then
    rm -rf "$ATTACHMENTS_TMP_DIR"
  fi
  if [[ $exit_code -ne 0 ]]; then
    log "ERROR: support-agent exiting with code $exit_code"
    # IMPORTANT: this regex intentionally drops any line that lacks a
    # `[HH:MM:SS]` log() prefix — including the JSON context bundles printed
    # in dry-run mode, which contain customer email bodies / addresses /
    # headers (PII). Don't loosen this filter without redacting bundle
    # contents first; otherwise `nightly-failure` GitHub issues could leak
    # customer data via the failure-issue body.
    local sanitized_log
    sanitized_log=$(grep -E '^\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]' "$LOG_FILE" 2>/dev/null | tail -20 \
      || echo "No log available")
    if command -v gh &>/dev/null; then
      gh issue create \
        --repo JakubAnderwald/drafto \
        --title "support-agent failed ($(date +%Y-%m-%d))" \
        --label "nightly-failure" \
        --body "$(cat <<EOF
The real-time support agent exited with code \`$exit_code\` on $(date '+%Y-%m-%d at %H:%M:%S').

### Script log (timestamped entries only)

\`\`\`
$sanitized_log
\`\`\`

Full log on the Mac mini: \`logs/support/support-agent-$(date +%Y-%m-%d).log\` (gitignored).
EOF
        )" 2>/dev/null || log "WARNING: failed to file failure issue"
    else
      log "WARNING: gh CLI unavailable, no failure issue filed"
    fi
  fi
}
trap cleanup EXIT

# ── Self-update ─────────────────────────────────────────────────────────────
# Live runs first fast-forward this checkout, so a merged fix is live on the
# next tick (ADR-0126). Inside the lock: two modes can't change the files under
# each other. After an update the script starts again, because this bash is
# still reading the old file. A failed update is logged and the run goes on.
# SUPPORT_AUTOPULL=0 turns it off.
if [[ "$DRY_RUN" -eq 0 && "${SUPPORT_AUTOPULL:-1}" == "1" \
    && "${SUPPORT_AGENT_REEXECED:-0}" != "1" && -f "$SCRIPT_DIR/lib/checkout-update.sh" ]]; then
  # shellcheck source=lib/checkout-update.sh
  source "$SCRIPT_DIR/lib/checkout-update.sh"
  UPDATE_RC=0
  UPDATE_MSG=$(fast_forward_checkout "$REPO_ROOT") || UPDATE_RC=$?
  if [[ "$UPDATE_RC" -eq 10 ]]; then
    log "Self-update: $UPDATE_MSG; restarting"
    # exec keeps this PID and skips the EXIT trap, so release both by hand.
    rm -f "$LOCK_FILE"
    rm -rf "$ATTACHMENTS_TMP_DIR"
    export SUPPORT_AGENT_REEXECED=1
    exec /bin/bash "$SCRIPT_DIR/support-agent.sh" "${ORIG_ARGS[@]}"
  elif [[ "$UPDATE_RC" -ne 0 ]]; then
    log "WARNING: Self-update skipped, running the checked-out code: $UPDATE_MSG"
  fi
fi

# ── OAuth precondition + identity ───────────────────────────────────────────
OAUTH_FILE="$HOME/drafto-secrets/zoho-oauth.json"
if [[ -z "$FIXTURE" && ! -f "$OAUTH_FILE" ]]; then
  log "ERROR: $OAUTH_FILE not found."
  log "       Run: node scripts/lib/setup-zoho-oauth.mjs"
  exit 1
fi
# Derive the OAuth user's email from the secrets file rather than hardcoding,
# so the bundle handed to Claude matches whatever sender zoho-cli.mjs actually
# uses (cfg.primaryEmail). Falls back to a sensible default for fixture-only
# runs where the secrets file isn't required.
if [[ -f "$OAUTH_FILE" ]]; then
  OAUTH_USER_EMAIL=$(jq -r '.primary_email // empty' "$OAUTH_FILE" 2>/dev/null || echo "")
fi
OAUTH_USER_EMAIL="${OAUTH_USER_EMAIL:-support@drafto.eu}"

STATE_FILE="$REPO_ROOT/logs/support-state.json"

START_TIME=$(date +%s)
log "=== support-agent run started (dry-run=$DRY_RUN, label-only=$LABEL_ONLY, auto-classify=$AUTO_CLASSIFY, comment-sync=$COMMENT_SYNC, state-sync=$STATE_SYNC, phase=$PHASE, fixture=${FIXTURE:-none}) ==="

# auto-classify, comment-sync, and state-sync each invoke Claude per work unit.
if [[ "$AUTO_CLASSIFY" -eq 1 || "$COMMENT_SYNC" -eq 1 || "$STATE_SYNC" -eq 1 ]] \
    && ! command -v claude >/dev/null 2>&1; then
  log "ERROR: --auto-classify / --comment-sync / --state-sync require the claude CLI on PATH (looked in: \$PATH=$PATH)"
  exit 1
fi
# comment-sync and state-sync also need gh on PATH (already required by the
# failure-issue trap, but it's worth a clean upfront error message rather than
# discovering it inside the per-issue loop).
if [[ "$COMMENT_SYNC" -eq 1 || "$STATE_SYNC" -eq 1 ]] && ! command -v gh >/dev/null 2>&1; then
  log "ERROR: --comment-sync / --state-sync require the gh CLI on PATH"
  exit 1
fi

# ── --comment-sync sweep ────────────────────────────────────────────────────
# Iterates GitHub support issues (NOT Zoho list-pending). The two flows are
# orthogonal so they don't share the per-thread loop below; run --auto-classify
# and --comment-sync as separate launchd jobs (or back-to-back from a wrapper).
if [[ "$COMMENT_SYNC" -eq 1 ]]; then
  PROMPT_FILE="$SCRIPT_DIR/support-agent-prompt.md"
  if [[ ! -f "$PROMPT_FILE" ]]; then
    log "ERROR: prompt file missing: $PROMPT_FILE"
    exit 1
  fi
  PROMPT_TEXT=$(cat "$PROMPT_FILE")

  if ! ISSUES_JSON=$(node "$SCRIPT_DIR/lib/github-sync.mjs" list-support-issues --state all 2>>"$LOG_FILE"); then
    # Transient GitHub API failures (e.g. HTTP 504) sometimes outlast the
    # 4-attempt retry window in github-sync.mjs's runGh. Skip this tick — the
    # next 60-second launchd run will retry — rather than exit non-zero, which
    # would fire the cleanup trap and file a noise `support-agent failed`
    # GitHub issue. The cleanup trap still catches genuine crashes (missing
    # OAuth file, claude CLI gone, etc.).
    log "WARNING: github-sync list-support-issues failed (transient?); skipping this comment-sync tick"
    exit 0
  fi
  ISSUE_COUNT=$(echo "$ISSUES_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$ISSUE_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric ISSUE_COUNT='$ISSUE_COUNT' (jq output malformed?)"
    exit 1
  fi
  log "Found $ISSUE_COUNT support-labelled issues"

  # Issues skipped for lack of a Zoho route, collected into ONE line after the
  # loop and logged once per daily log file per distinct set. A line every
  # 60-second tick would bury the log in legacy Apps-Script-era issues that
  # will never have a route; a new unroutable issue still shows up at once.
  UNROUTED_ISSUES=""
  for IDX in $(seq 0 $((ISSUE_COUNT - 1))); do
    ISSUE_ENTRY=$(echo "$ISSUES_JSON" | jq ".[${IDX}]")
    ISSUE_NUMBER=$(echo "$ISSUE_ENTRY" | jq -r '.number')
    ISSUE_BODY=$(echo "$ISSUE_ENTRY" | jq -r '.body // ""')

    # Resolve where this issue's progress emails go (github-sync.mjs
    # resolveIssueRoute): state.issues[<n>] first — zohoThreadId, or the
    # inbound zohoMessageId + zohoSubject recorded at filing time for a
    # customer's first email, which Zoho never gives a threadId — then the
    # issue-body footer's ids, only when state has neither. The recipient is
    # always the runner-recorded reporterEmail. The body is piped in from
    # list-support-issues so this costs no extra gh call.
    if ! ROUTE_JSON=$(printf '%s' "$ISSUE_BODY" | node "$SCRIPT_DIR/lib/github-sync.mjs" issue-route \
        "$ISSUE_NUMBER" --body-file - --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
      log "WARNING: github-sync issue-route failed for issue #$ISSUE_NUMBER; skipping this tick"
      continue
    fi
    if [[ "$(echo "$ROUTE_JSON" | jq -r '.routable')" != "true" ]]; then
      UNROUTED_ISSUES="$UNROUTED_ISSUES #$ISSUE_NUMBER"
      continue
    fi
    THREAD_ID=$(echo "$ROUTE_JSON" | jq -r '.threadId // empty')
    ROUTE_MESSAGE_ID=$(echo "$ROUTE_JSON" | jq -r '.messageId // empty')

    # Per-issue cursor. With none yet, an issue whose route was recorded at
    # filing (state has the inbound zohoMessageId — every filing since issue
    # #658) starts from issue.createdAt: everything posted after filing is news
    # to the customer. Any other issue only became routable after the fact
    # (the issue-footer fallback, a linked customer reply recording a thread,
    # or a state file rebuilt from scratch), so its comment history was never
    # meant for this route: bootstrap the cursor to now and forward only what
    # comes next, instead of emailing the customer months of backlog.
    CURSOR=""
    FILED_MESSAGE_ID=""
    if [[ -f "$STATE_FILE" ]]; then
      CURSOR=$(jq -r --arg n "$ISSUE_NUMBER" '.issues[$n].lastGithubCommentSyncAt // empty' "$STATE_FILE" 2>/dev/null || echo "")
      FILED_MESSAGE_ID=$(jq -r --arg n "$ISSUE_NUMBER" '.issues[$n].zohoMessageId // empty' "$STATE_FILE" 2>/dev/null || echo "")
    fi
    if [[ -z "$CURSOR" && -n "$FILED_MESSAGE_ID" ]]; then
      CURSOR=$(echo "$ISSUE_ENTRY" | jq -r '.createdAt')
    elif [[ -z "$CURSOR" ]]; then
      BOOTSTRAP_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      if node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-cursor "$ISSUE_NUMBER" "$BOOTSTRAP_AT" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "Comment-sync: issue #$ISSUE_NUMBER is routable but has no cursor; forwarding comments from $BOOTSTRAP_AT on (earlier ones are not sent)"
      else
        log "WARNING: set-issue-cursor (bootstrap) failed for issue #$ISSUE_NUMBER"
      fi
      continue
    fi

    if ! NEW_COMMENTS=$(node "$SCRIPT_DIR/lib/github-sync.mjs" list-new-comments "$ISSUE_NUMBER" \
        --since "$CURSOR" --bot-user "$SUPPORT_BOT_GH_USER" 2>>"$LOG_FILE"); then
      log "WARNING: github-sync list-new-comments failed for issue #$ISSUE_NUMBER"
      continue
    fi
    NEW_COUNT=$(echo "$NEW_COMMENTS" | jq 'length' 2>/dev/null || echo "0")
    if ! [[ "$NEW_COUNT" =~ ^[0-9]+$ ]]; then
      log "WARNING: unexpected non-numeric NEW_COUNT='$NEW_COUNT' for issue #$ISSUE_NUMBER; skipping"
      continue
    fi
    if [[ "$NEW_COUNT" -eq 0 ]]; then
      continue
    fi
    log "Issue #$ISSUE_NUMBER: $NEW_COUNT new comment(s) since $CURSOR (thread=${THREAD_ID:-<none>}, message=${ROUTE_MESSAGE_ID:-<none>})"

    BUILD_INPUT=$(jq -n \
      --argjson issue "$ISSUE_ENTRY" \
      --argjson comments "$NEW_COMMENTS" \
      --argjson route "$ROUTE_JSON" \
      '{
         kind: "github_comment_batch",
         issue: { number: $issue.number, title: $issue.title, state: $issue.state },
         comments: $comments,
         zohoRoute: $route
       }')
    if ! BUNDLE=$(echo "$BUILD_INPUT" | node "$SCRIPT_DIR/lib/build-bundle.mjs" 2>>"$LOG_FILE"); then
      log "ERROR: build-bundle (github_comment_batch) failed for issue #$ISSUE_NUMBER"
      continue
    fi

    CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
      "$PROMPT_TEXT" "$BUNDLE")
    log "Invoking claude for issue #$ISSUE_NUMBER (comment-sync, phase=$PHASE)"
    CLAUDE_OUTPUT_FILE=$(mktemp -t support-agent-out.XXXXXX)
    EXIT_CODE=0
    node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --no-chrome --strict-mcp-config \
        >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?
    if [[ $EXIT_CODE -eq 124 ]]; then
      log "WARNING: claude timed out (>${CLAUDE_CALL_TIMEOUT_SEC}s) for issue #$ISSUE_NUMBER comment-sync — skipping; next tick retries"
      rm -f "$CLAUDE_OUTPUT_FILE"
      continue
    elif [[ $EXIT_CODE -ne 0 ]]; then
      log "ERROR: claude exited non-zero ($EXIT_CODE) for issue #$ISSUE_NUMBER comment-sync"
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      rm -f "$CLAUDE_OUTPUT_FILE"
      continue
    fi
    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
    SUMMARY_LINE=$(grep -E '^thread=[^ ]+ action=[^ ]+ issue=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
    rm -f "$CLAUDE_OUTPUT_FILE"
    if [[ -z "$SUMMARY_LINE" ]]; then
      log "WARNING: no well-formed summary line returned by claude for issue #$ISSUE_NUMBER comment-sync"
      continue
    fi
    log "Claude summary: $SUMMARY_LINE"
    ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')

    if [[ "$ACTION" == "sync-comment" ]]; then
      # Advance the cursor to the most recent comment's createdAt — that's
      # what bounds the next run's --since. Prefer ISO `created_at` (gh api
      # raw shape); fall back to camelCase for symmetry with our normalisers.
      LATEST=$(echo "$NEW_COMMENTS" | jq -r 'map(.created_at // .createdAt) | max' 2>/dev/null || echo "")
      if [[ -z "$LATEST" || "$LATEST" == "null" ]]; then
        log "WARNING: could not derive cursor for issue #$ISSUE_NUMBER (no created_at on new comments)"
      elif ! node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-cursor "$ISSUE_NUMBER" "$LATEST" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "WARNING: state-cli set-issue-cursor failed for issue #$ISSUE_NUMBER"
      fi
    elif [[ "$ACTION" == "noop" ]]; then
      : # Claude saw nothing to forward (e.g. all comments turned out to be
        # bot-authored after re-checking) — leave the cursor untouched so we
        # retry on the next run.
    else
      log "WARNING: unexpected action '$ACTION' from claude for issue #$ISSUE_NUMBER comment-sync"
    fi
  done

  if [[ -n "$UNROUTED_ISSUES" ]]; then
    UNROUTED_LINE="Comment-sync: no Zoho route (no thread id, no message id + reporter email) for issue(s)$UNROUTED_ISSUES; skipping"
    if ! grep -qF -- "$UNROUTED_LINE" "$LOG_FILE" 2>/dev/null; then
      log "$UNROUTED_LINE"
    fi
  fi
  log "=== support-agent comment-sync completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── --state-sync sweep ──────────────────────────────────────────────────────
# Iterates GitHub support issues. For each, compares current state +
# stateReason against state.issues[<n>].lastKnownState. Bootstrap (no prior
# state) records current state silently; transitions build a
# github_state_change bundle and Claude composes the customer-facing email.
if [[ "$STATE_SYNC" -eq 1 ]]; then
  PROMPT_FILE="$SCRIPT_DIR/support-agent-prompt.md"
  if [[ ! -f "$PROMPT_FILE" ]]; then
    log "ERROR: prompt file missing: $PROMPT_FILE"
    exit 1
  fi
  PROMPT_TEXT=$(cat "$PROMPT_FILE")

  if ! ISSUES_JSON=$(node "$SCRIPT_DIR/lib/github-sync.mjs" list-support-issues --state all 2>>"$LOG_FILE"); then
    # Same transient-API rationale as the --comment-sync branch above. Skip
    # this tick rather than file a noise failure issue.
    log "WARNING: github-sync list-support-issues failed (transient?); skipping this state-sync tick"
    exit 0
  fi
  ISSUE_COUNT=$(echo "$ISSUES_JSON" | jq 'length' 2>/dev/null || echo "0")
  if ! [[ "$ISSUE_COUNT" =~ ^[0-9]+$ ]]; then
    log "ERROR: unexpected non-numeric ISSUE_COUNT='$ISSUE_COUNT' (jq output malformed?)"
    exit 1
  fi
  log "State-sync: found $ISSUE_COUNT support-labelled issues"

  for IDX in $(seq 0 $((ISSUE_COUNT - 1))); do
    ISSUE_ENTRY=$(echo "$ISSUES_JSON" | jq ".[${IDX}]")
    ISSUE_NUMBER=$(echo "$ISSUE_ENTRY" | jq -r '.number')
    NEW_STATE=$(echo "$ISSUE_ENTRY" | jq -r '.state // empty' | tr '[:upper:]' '[:lower:]')
    NEW_REASON=$(echo "$ISSUE_ENTRY" | jq -r '.stateReason // empty' | tr '[:upper:]' '[:lower:]')
    if [[ "$NEW_REASON" == "null" ]]; then
      NEW_REASON=""
    fi
    if [[ -z "$NEW_STATE" ]]; then
      log "WARNING: issue #$ISSUE_NUMBER has no .state field; skipping"
      continue
    fi

    # Look up the persisted lastKnownState. Missing → bootstrap.
    OLD_STATE=""
    OLD_REASON=""
    if [[ -f "$STATE_FILE" ]]; then
      OLD_STATE=$(jq -r --arg n "$ISSUE_NUMBER" \
        '.issues[$n].lastKnownState.state // empty' "$STATE_FILE" 2>/dev/null || echo "")
      OLD_REASON=$(jq -r --arg n "$ISSUE_NUMBER" \
        '.issues[$n].lastKnownState.state_reason // empty' "$STATE_FILE" 2>/dev/null || echo "")
      if [[ "$OLD_REASON" == "null" ]]; then
        OLD_REASON=""
      fi
    fi

    if [[ -z "$OLD_STATE" ]]; then
      log "State-sync: bootstrapping issue #$ISSUE_NUMBER (state=$NEW_STATE,reason=${NEW_REASON:-null})"
      if ! node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-state "$ISSUE_NUMBER" \
          "$NEW_STATE" "$NEW_REASON" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "WARNING: set-issue-state (bootstrap) failed for issue #$ISSUE_NUMBER"
      fi
      continue
    fi

    if [[ "$NEW_STATE" == "$OLD_STATE" && "$NEW_REASON" == "$OLD_REASON" ]]; then
      continue
    fi

    log "State-sync: issue #$ISSUE_NUMBER transitioned ${OLD_STATE}/${OLD_REASON:-null} → ${NEW_STATE}/${NEW_REASON:-null}"

    # Same route resolution as --comment-sync (state first, footer fallback;
    # a first-contact filing routes by its inbound message id). Resolve it
    # before state-change-info so an unroutable issue costs no further gh
    # calls. A resolver failure leaves lastKnownState alone, so the next tick
    # retries the transition.
    ISSUE_BODY=$(echo "$ISSUE_ENTRY" | jq -r '.body // ""')
    if ! ROUTE_JSON=$(printf '%s' "$ISSUE_BODY" | node "$SCRIPT_DIR/lib/github-sync.mjs" issue-route \
        "$ISSUE_NUMBER" --body-file - --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
      log "WARNING: github-sync issue-route failed for issue #$ISSUE_NUMBER; retrying next tick"
      continue
    fi
    if [[ "$(echo "$ROUTE_JSON" | jq -r '.routable')" != "true" ]]; then
      # Nothing can reach the customer. Decide here, deterministically, rather
      # than handing Claude a bundle it cannot route: advance lastKnownState
      # so the transition isn't re-detected every tick, and say so loudly —
      # this customer will not hear about the change.
      log "WARNING: State-sync: issue #$ISSUE_NUMBER has no Zoho route (no thread id, no message id + reporter email); recording ${NEW_STATE}/${NEW_REASON:-null} without notifying the customer"
      if ! node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-state "$ISSUE_NUMBER" \
          "$NEW_STATE" "$NEW_REASON" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "WARNING: set-issue-state failed for issue #$ISSUE_NUMBER"
      fi
      continue
    fi

    if ! INFO=$(printf '%s' "$ISSUE_BODY" | node "$SCRIPT_DIR/lib/github-sync.mjs" state-change-info \
        "$ISSUE_NUMBER" --bot-user "$SUPPORT_BOT_GH_USER" --body-file - 2>>"$LOG_FILE"); then
      log "WARNING: state-change-info failed for issue #$ISSUE_NUMBER"
      continue
    fi

    BUILD_INPUT=$(jq -n \
      --argjson issue "$ISSUE_ENTRY" \
      --arg oldState "$OLD_STATE" \
      --arg oldReason "$OLD_REASON" \
      --arg newState "$NEW_STATE" \
      --arg newReason "$NEW_REASON" \
      --argjson info "$INFO" \
      --argjson route "$ROUTE_JSON" \
      '{
         kind: "github_state_change",
         issue: { number: $issue.number, title: $issue.title },
         oldState: { state: $oldState, state_reason: (if $oldReason == "" then null else $oldReason end) },
         newState: { state: $newState, state_reason: (if $newReason == "" then null else $newReason end) },
         lastComment: $info.lastComment,
         platforms: $info.platforms,
         zohoRoute: $route
       }')
    if ! BUNDLE=$(echo "$BUILD_INPUT" | node "$SCRIPT_DIR/lib/build-bundle.mjs" 2>>"$LOG_FILE"); then
      log "ERROR: build-bundle (github_state_change) failed for issue #$ISSUE_NUMBER"
      continue
    fi
    # Production release train: state-change-info reports webShipsOnMerge=false
    # while the factory checkout's logs/release-train.json has enabled=true or
    # webStaged=true (github-sync.mjs getReleaseTrainStatus): webStaged stays
    # set after the train is turned off, until release-train.mjs unstage-web
    # turns Vercel's auto-assignment back on. A merged web fix then
    # waits for the train instead of reaching drafto.eu, so the prompt must not
    # say "live on drafto.eu now". liveNoticeFollows is true only when that
    # file was read and says enabled=true: the train is on, so its ship-time
    # "Now live" comment will reach the customer and the prompt may promise
    # that email. Staged with the train off, corrupt or unverifiable, nothing
    # is scheduled to send it, so the prompt says only "We've fixed this." for
    # a web fix. build-bundle.mjs copies only the fields it knows, so both
    # flags are added to its output here. Anything but a literal true counts
    # as false, the cautious wording. That includes a factory checkout that
    # can't be reached (its build volume locked or unmounted):
    # getReleaseTrainStatus then reports the state as unverifiable, on and
    # staged, never as a train that is off.
    if ! BUNDLE=$(echo "$BUNDLE" | jq --argjson info "$INFO" \
        '. + { webShipsOnMerge: ($info.webShipsOnMerge == true), liveNoticeFollows: ($info.liveNoticeFollows == true) }' 2>>"$LOG_FILE"); then
      log "ERROR: adding webShipsOnMerge to the github_state_change bundle failed for issue #$ISSUE_NUMBER"
      continue
    fi

    CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
      "$PROMPT_TEXT" "$BUNDLE")
    log "Invoking claude for issue #$ISSUE_NUMBER (state-sync, phase=$PHASE)"
    CLAUDE_OUTPUT_FILE=$(mktemp -t support-agent-out.XXXXXX)
    EXIT_CODE=0
    node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --no-chrome --strict-mcp-config \
        >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?
    if [[ $EXIT_CODE -eq 124 ]]; then
      log "WARNING: claude timed out (>${CLAUDE_CALL_TIMEOUT_SEC}s) for issue #$ISSUE_NUMBER state-sync — skipping; next tick retries"
      rm -f "$CLAUDE_OUTPUT_FILE"
      continue
    elif [[ $EXIT_CODE -ne 0 ]]; then
      log "ERROR: claude exited non-zero ($EXIT_CODE) for issue #$ISSUE_NUMBER state-sync"
      cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
      rm -f "$CLAUDE_OUTPUT_FILE"
      continue
    fi
    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
    SUMMARY_LINE=$(grep -E '^thread=[^ ]+ action=[^ ]+ issue=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
    rm -f "$CLAUDE_OUTPUT_FILE"
    if [[ -z "$SUMMARY_LINE" ]]; then
      log "WARNING: no summary line returned by claude for issue #$ISSUE_NUMBER state-sync"
      continue
    fi
    log "Claude summary: $SUMMARY_LINE"
    ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')

    case "$ACTION" in
      sync-state|noop)
        # Advance the cursor on both sync-state (email sent) and noop
        # (Claude classified the transition as one we don't act on, e.g.
        # open → open with a stale stateReason rewrite). Either way the
        # transition is "handled" — leaving it would re-fire forever.
        if ! node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-state "$ISSUE_NUMBER" \
            "$NEW_STATE" "$NEW_REASON" \
            --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
          log "WARNING: set-issue-state failed for issue #$ISSUE_NUMBER"
        fi
        ;;
      *)
        log "WARNING: unexpected action '$ACTION' for issue #$ISSUE_NUMBER state-sync; not advancing cursor"
        ;;
    esac
  done

  log "=== support-agent state-sync completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# ── Cheap pre-check: list-pending ───────────────────────────────────────────
if [[ -n "$FIXTURE" ]]; then
  if [[ ! -f "$FIXTURE" ]]; then
    log "ERROR: fixture file not found: $FIXTURE"
    exit 1
  fi
  PENDING=$(cat "$FIXTURE")
  log "Pre-check: loaded fixture $FIXTURE"
else
  if ! PENDING=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" list-pending 2>>"$LOG_FILE"); then
    # Transient Zoho API failure. Skip this auto-classify tick — the next
    # 60-second launchd run will retry — rather than file a noise failure
    # issue via the cleanup trap.
    log "WARNING: zoho-cli list-pending failed (transient?); skipping this auto-classify tick"
    exit 0
  fi
fi

PENDING_COUNT=$(echo "$PENDING" | jq 'length' 2>/dev/null || echo "0")
log "Pre-check: $PENDING_COUNT pending Zoho threads"

if [[ "$PENDING_COUNT" -eq 0 ]]; then
  log "No work; exiting."
  log "=== support-agent run completed in $(( $(date +%s) - START_TIME ))s ==="
  exit 0
fi

# The list-pending entry carries only Zoho's short `summary`. When the entry
# stands in for the whole thread (a singleton, or get-thread failed), add its
# full body as `content`, which `get-thread --with-content 1` adds itself.
# Reads the loop's ENTRY, MSG_ID, FOLDER_ID and TRACK_ID. stdout is the JSON
# entry, so the warning goes to stderr (log also appends it to the log file).
entry_with_content() {
  local content_json
  if [[ -n "$MSG_ID" && -n "$FOLDER_ID" ]] \
      && content_json=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" get-content "$FOLDER_ID" "$MSG_ID" \
        2>>"$LOG_FILE"); then
    echo "$ENTRY" | jq --argjson c "$content_json" '. + {content: $c.content}'
  else
    log "WARNING: get-content failed for $TRACK_ID; the agent sees only the summary" >&2
    echo "$ENTRY" | jq '. + {contentError: "full body unavailable; summary only"}'
  fi
}

# ── Per-thread loop ─────────────────────────────────────────────────────────
# list-pending dedupes in zoho-cli.mjs, so each iteration here corresponds to
# a unique conversation. The list entry IS the latest message in that thread
# (Zoho returns newest-first; lib keeps first occurrence). Singleton inbound
# messages don't get a threadId assigned by Zoho until they're replied to —
# we treat those as 1-message threads keyed off messageId for tracking, and
# label them via add-message-label instead of add-label.
LABEL_FAILURES=0
CLOSED_IDS=" "
for THREAD_INDEX in $(seq 0 $((PENDING_COUNT - 1))); do
  ENTRY=$(echo "$PENDING" | jq ".[${THREAD_INDEX}]")
  THREAD_ID=$(echo "$ENTRY" | jq -r '.threadId // empty')
  MSG_ID=$(echo "$ENTRY" | jq -r '.messageId // .id // empty')
  FOLDER_ID=$(echo "$ENTRY" | jq -r '.folderId // empty')
  SENDER=$(echo "$ENTRY" | jq -r '.fromAddress // .sender // empty')
  # Raw Zoho /messages/view entries carry the subject; record-filed-issue
  # persists it so message-id-routed progress emails reuse it as "Re: …".
  SUBJECT=$(echo "$ENTRY" | jq -r '.subject // empty')
  TRACK_ID="${THREAD_ID:-$MSG_ID}"
  if [[ -z "$TRACK_ID" ]]; then
    log "WARNING: pending entry $THREAD_INDEX has no threadId/messageId — skipping"
    continue
  fi

  # The operator's reply to an escalation email ("done" / "spam", ADR-0126).
  # Handled in node and never passed to Claude, which could answer it or file
  # it as a public issue. On failure the reply stays pending for the next tick.
  # "not-a-reply" is a stranger's mail with that subject: it goes on to Claude.
  # The code alone is enough to look: an edited subject may have lost the rest.
  if [[ "$AUTO_CLASSIFY" -eq 1 ]] \
      && [[ "$SUBJECT" == *"[Drafto Support] NeedsHuman:"* || "$SUBJECT" == *"[ref:"* ]]; then
    REPLY_ACTION=""
    if REPLY_RESULT=$(echo "$ENTRY" | node "$SCRIPT_DIR/lib/escalation-reply.mjs" handle \
        --state-file "$STATE_FILE" --admin-email "$ADMIN_EMAIL" \
        --support-email "$OAUTH_USER_EMAIL" 2>>"$LOG_FILE"); then
      REPLY_ACTION=$(echo "$REPLY_RESULT" | jq -r '.action')
      CLOSED_IDS="$CLOSED_IDS$(echo "$REPLY_RESULT" | jq -r '[.closed[] + " "] | add // ""')"
      log "Escalation reply $MSG_ID: $REPLY_ACTION$(echo "$REPLY_RESULT" | jq -r 'if .error then " (\(.error)); next tick retries" else "" end')"
    else
      log "WARNING: escalation reply $MSG_ID failed; next tick retries"
    fi
    if [[ "$REPLY_ACTION" != "not-a-reply" ]]; then
      continue
    fi
  fi
  # $PENDING was listed before any reply was handled, so a message one of them
  # just closed is still in it.
  if [[ -n "$MSG_ID" && "$CLOSED_IDS" == *" $MSG_ID "* ]]; then
    log "Skipping $TRACK_ID: closed by an escalation reply"
    continue
  fi

  # Cooldown: if this thread/singleton was escalated in the last 24h, skip
  # re-classification. `lastAdminNotificationAt` is bumped by the `escalated`
  # action branch below; honor it here so a NeedsHuman singleton doesn't burn
  # a Claude call every tick. (Real case: msg 1777408758140014300 cycled
  # ~1440x/day from 2026-05-05 onward — Claude returned `escalated`, bash
  # bumped the timestamp, but list-pending kept surfacing the message because
  # `isTerminalSupportLabel` deliberately treats NeedsHuman as non-terminal.)
  # Scoped to the production --auto-classify path. --dry-run inspection runs
  # and --label-only sweeps both want to see every entry, and --fixture
  # replays are deterministic by design — none of them should be filtered by
  # the live state's cooldown.
  if [[ "$AUTO_CLASSIFY" -eq 1 && -z "$FIXTURE" && -f "$STATE_FILE" ]]; then
    LAST_NOTIFIED=$(jq -r --arg k "$TRACK_ID" \
      '.threads[$k].lastAdminNotificationAt // empty' "$STATE_FILE" 2>/dev/null || echo "")
    if [[ -n "$LAST_NOTIFIED" ]]; then
      # state-cli writes ISO 8601 UTC timestamps (suffix Z). macOS `date -j -f`
      # defaults to the local timezone, so prefix TZ=UTC to interpret the
      # value as UTC; otherwise CEST hosts would compute an age ~2h larger
      # than reality.
      LAST_NOTIFIED_SEC=$(TZ=UTC date -j -f '%Y-%m-%dT%H:%M:%S' "${LAST_NOTIFIED%.*}" +%s 2>/dev/null || echo 0)
      if [[ "$LAST_NOTIFIED_SEC" -gt 0 ]]; then
        AGE_SEC=$(( $(date +%s) - LAST_NOTIFIED_SEC ))
        ESCALATED_COOLDOWN_SEC="${ESCALATED_COOLDOWN_SEC:-86400}"
        if ! [[ "$ESCALATED_COOLDOWN_SEC" =~ ^[0-9]+$ ]]; then
          log "ERROR: ESCALATED_COOLDOWN_SEC must be a non-negative integer (got '$ESCALATED_COOLDOWN_SEC')"
          exit 1
        fi
        if [[ "$AGE_SEC" -lt "$ESCALATED_COOLDOWN_SEC" ]]; then
          log "Skipping $TRACK_ID: already escalated at $LAST_NOTIFIED (cooldown ${ESCALATED_COOLDOWN_SEC}s)"
          continue
        fi
      fi
    fi
  fi

  if [[ "$LABEL_ONLY" -eq 1 ]]; then
    if [[ -n "$THREAD_ID" ]]; then
      log "Applying Drafto/Support/Seen to thread $THREAD_ID"
      if node "$SCRIPT_DIR/lib/zoho-cli.mjs" add-label "$THREAD_ID" "Drafto/Support/Seen" \
          >>"$LOG_FILE" 2>&1; then
        log "Labelled thread $THREAD_ID"
      else
        LABEL_FAILURES=$((LABEL_FAILURES + 1))
        log "ERROR: add-label failed for thread $THREAD_ID"
      fi
    elif [[ -n "$MSG_ID" ]]; then
      log "Applying Drafto/Support/Seen to message $MSG_ID (singleton, no threadId)"
      if node "$SCRIPT_DIR/lib/zoho-cli.mjs" add-message-label "$MSG_ID" "Drafto/Support/Seen" \
          >>"$LOG_FILE" 2>&1; then
        log "Labelled message $MSG_ID"
      else
        LABEL_FAILURES=$((LABEL_FAILURES + 1))
        log "ERROR: add-message-label failed for message $MSG_ID"
      fi
    fi
    continue
  fi

  # --dry-run / --auto-classify path: build a context bundle.
  log "Building bundle for $TRACK_ID (threadId=${THREAD_ID:-<none>}, msgId=$MSG_ID)"
  THREAD_JSON='null'
  HEADERS_JSON='{}'
  if [[ -n "$FIXTURE" ]]; then
    # Fixtures already wrap messages in {threadId, messages, headers, ...}.
    THREAD_JSON=$(echo "$ENTRY" | jq '{ threadId: (.threadId // null), messages: (.messages // [.]) }')
    HEADERS_JSON=$(echo "$ENTRY" | jq '.headers // {}')
  else
    if [[ -n "$THREAD_ID" ]]; then
      # get-thread returns a raw [<msg>, ...] array, oldest-first, with full
      # bodies on the newest messages. Wrap it as {threadId, messages} so
      # bundle.thread has the same shape as fixtures.
      if MSGS_JSON=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" get-thread "$THREAD_ID" \
          --with-content 1 2>>"$LOG_FILE"); then
        THREAD_JSON=$(jq -n \
          --argjson messages "$MSGS_JSON" \
          --arg threadId "$THREAD_ID" \
          '{ threadId: $threadId, messages: $messages }')
      else
        log "WARNING: get-thread failed for $THREAD_ID; falling back to list-pending entry"
        THREAD_JSON=$(jq -n --argjson entry "$(entry_with_content)" --arg threadId "$THREAD_ID" \
          '{ threadId: $threadId, messages: [$entry] }')
      fi
    else
      # No threadId yet — treat the list-pending entry as a 1-message thread.
      THREAD_JSON=$(jq -n --argjson entry "$(entry_with_content)" \
        '{ threadId: null, messages: [$entry] }')
    fi
    # Headers come from the list-pending entry's message id+folder id, since
    # that entry IS the latest message in the thread. The header endpoint is
    # folder-scoped (see zoho-cli.mjs ZOHO_API_PATHS.messageHeader).
    if [[ -n "$MSG_ID" && -n "$FOLDER_ID" ]]; then
      if HEADERS_JSON_TMP=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" get-headers "$FOLDER_ID" "$MSG_ID" \
          2>>"$LOG_FILE"); then
        HEADERS_JSON="$HEADERS_JSON_TMP"
      else
        log "WARNING: get-headers failed for $TRACK_ID (folder=$FOLDER_ID, msg=$MSG_ID); headers omitted"
      fi
    else
      log "WARNING: pending entry for $TRACK_ID has no folderId/messageId — headers omitted"
    fi
  fi

  # Read state once per bundle so humanIntervened / rateLimitOk /
  # shouldNotifyAdmin reflect what we'd actually do. Missing file → empty
  # state (build-bundle.mjs handles this).
  if [[ -f "$STATE_FILE" ]]; then
    STATE_JSON=$(cat "$STATE_FILE")
  else
    STATE_JSON='{}'
  fi

  # Phase F linked-thread detection: if any message in the thread carries a
  # Drafto/Support/Issue/<n> label, the customer is replying on a
  # conversation we've already filed. Pre-fetch once here so the prompt's
  # step 4.5 can branch deterministically. Singletons (no threadId) are
  # never linked (they're definitionally first contact).
  LINKED_ISSUE=""
  if [[ -n "$THREAD_ID" && -z "$FIXTURE" && "$PHASE" =~ ^[FG]$ ]]; then
    if ! LINKED_ISSUE=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" find-linked-issue "$THREAD_ID" \
        2>>"$LOG_FILE"); then
      log "WARNING: find-linked-issue failed for $TRACK_ID; treating as unlinked"
      LINKED_ISSUE=""
    fi
  fi

  # Upgrade a first-contact issue to thread routing. An issue filed from a
  # customer's first email has only the inbound message id as its route. Once
  # the customer replies, that reply lands in a real Zoho thread that carries
  # our Drafto/Support/Issue/<n> label. Record that thread so later progress
  # emails go to the latest message in the conversation. The thread id comes
  # from Zoho and the issue number from our own label, so neither passes
  # through the LLM. Live --auto-classify only: --dry-run never mutates state.
  # Write only when the lookup SUCCEEDED and found nothing: a failed read must
  # never be mistaken for "no thread recorded" and overwrite a stored one.
  if [[ "$AUTO_CLASSIFY" -eq 1 && -n "$THREAD_ID" && "$LINKED_ISSUE" =~ ^[0-9]+$ ]]; then
    if KNOWN_THREAD_ID=$(node "$SCRIPT_DIR/lib/state-cli.mjs" get-issue-zoho-thread-id "$LINKED_ISSUE" \
        --state-file "$STATE_FILE" 2>>"$LOG_FILE"); then
      if [[ -z "$KNOWN_THREAD_ID" ]]; then
        if node "$SCRIPT_DIR/lib/state-cli.mjs" set-issue-field "$LINKED_ISSUE" zohoThreadId "$THREAD_ID" \
            --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
          log "Issue #$LINKED_ISSUE: recorded Zoho thread $THREAD_ID from a linked customer reply; progress emails now route by thread"
        else
          log "WARNING: set-issue-field zohoThreadId failed for issue #$LINKED_ISSUE (thread $THREAD_ID)"
        fi
      fi
    else
      log "WARNING: get-issue-zoho-thread-id failed for issue #$LINKED_ISSUE; not recording thread $THREAD_ID"
    fi
  fi

  # Attachment fetch (Phase F+ only). Download every attachment on the
  # latest message to a per-thread tmpdir so the prompt's step 8.0 can
  # upload them when classifying as bug/feature. We always download
  # regardless of intent because bash doesn't know what Claude will
  # classify; unused files get reaped by the EXIT trap. Failures here
  # never block filing — issue without attachments is strictly better
  # than no filing.
  ATTACHMENTS_JSON='[]'
  if [[ -z "$FIXTURE" && -n "$MSG_ID" && -n "$FOLDER_ID" && "$PHASE" =~ ^[FG]$ ]]; then
    if INFO_JSON=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" get-attachment-info \
        "$FOLDER_ID" "$MSG_ID" 2>>"$LOG_FILE"); then
      INFO_COUNT=$(echo "$INFO_JSON" | jq 'length' 2>/dev/null || echo "0")
      if ! [[ "$INFO_COUNT" =~ ^[0-9]+$ ]]; then INFO_COUNT=0; fi
      if [[ "$INFO_COUNT" -gt 0 ]]; then
        # One tmp subdir per message (TRACK_ID may be a threadId or messageId).
        # Sanitise to be safe — TRACK_ID comes from Zoho's API so it's almost
        # certainly digits, but we don't want a stray slash to escape.
        SAFE_TRACK=$(printf '%s' "$TRACK_ID" | tr -c 'A-Za-z0-9._-' '_')
        MSG_TMP_DIR="$ATTACHMENTS_TMP_DIR/$SAFE_TRACK"
        mkdir -p "$MSG_TMP_DIR"
        DOWNLOADED_JSON='[]'
        # 25 MB applies to BOTH the per-file size and the cumulative-per-thread
        # total. Tracking only per-file would let a thread with five 6 MB
        # attachments slip past, then base64-expand to ~40 MB during step 8.0
        # uploads (1.33x blowup) and risk OOMs in Node's heap when the prompt
        # builds the upload payload.
        ATT_TOTAL_BYTES=0
        ATT_BUDGET=26214400
        for AIDX in $(seq 0 $((INFO_COUNT - 1))); do
          ATT=$(echo "$INFO_JSON" | jq ".[${AIDX}]")
          ATT_ID=$(echo "$ATT" | jq -r '.attachmentId')
          ATT_NAME=$(echo "$ATT" | jq -r '.filename // ("attachment-" + (.attachmentId|tostring))')
          ATT_SIZE=$(echo "$ATT" | jq -r '.size // 0')
          ATT_INLINE=$(echo "$ATT" | jq -r '.isInline // false')
          # Per-file cap — same as the per-run budget, since one file at the
          # cap is allowed but anything over is rejected outright.
          if [[ "$ATT_SIZE" =~ ^[0-9]+$ && "$ATT_SIZE" -gt "$ATT_BUDGET" ]]; then
            log "WARNING: skipping oversized attachment ($ATT_SIZE B) for $TRACK_ID: $ATT_NAME"
            continue
          fi
          # Per-run cumulative budget — stop downloading further attachments
          # once the next file would push the total over the cap. We `break`
          # rather than `continue` because attachments are typically returned
          # smallest-first by Zoho, but even when that's not the case, bailing
          # protects the host from an unbounded base64 expansion.
          if [[ "$ATT_SIZE" =~ ^[0-9]+$ ]] \
              && [[ $((ATT_TOTAL_BYTES + ATT_SIZE)) -gt "$ATT_BUDGET" ]]; then
            log "WARNING: per-run attachment budget ($ATT_BUDGET B) exhausted for $TRACK_ID; skipping $ATT_NAME and any later files"
            break
          fi
          # Sanitise filename for the tmpfile: same regex Apps Script uses
          # (a-z, A-Z, 0-9, dot, underscore, hyphen). Length-cap at 100 chars
          # so a pathological filename can't bust PATH_MAX. The full original
          # filename (UTF-8 etc.) is still preserved in the JSON metadata for
          # the prompt to use when picking the GitHub repo path.
          SAFE_NAME=$(printf '%s' "$ATT_NAME" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-100)
          if [[ -z "$SAFE_NAME" ]]; then SAFE_NAME="attachment-${AIDX}"; fi
          LOCAL_PATH="$MSG_TMP_DIR/${AIDX}-${SAFE_NAME}"
          if DL_JSON=$(node "$SCRIPT_DIR/lib/zoho-cli.mjs" download-attachment \
              "$FOLDER_ID" "$MSG_ID" "$ATT_ID" --out "$LOCAL_PATH" 2>>"$LOG_FILE"); then
            # download-attachment returns {filename, size, contentType, path};
            # contentType comes from the Zoho response header (attachmentinfo
            # doesn't include it). Merge with the original filename.
            DL_CT=$(echo "$DL_JSON" | jq -r '.contentType // "application/octet-stream"')
            DL_SIZE=$(echo "$DL_JSON" | jq -r '.size // 0')
            DOWNLOADED_JSON=$(echo "$DOWNLOADED_JSON" | jq \
              --arg filename "$ATT_NAME" \
              --arg contentType "$DL_CT" \
              --argjson size "$DL_SIZE" \
              --arg localPath "$LOCAL_PATH" \
              --argjson isInline "$ATT_INLINE" \
              '. + [{filename: $filename, contentType: $contentType, size: $size, localPath: $localPath, isInline: $isInline}]')
            # Bump the cumulative budget tracker using the actual downloaded
            # size (Zoho's attachmentinfo size is occasionally a few bytes off
            # for inline parts after MIME unwrapping).
            if [[ "$DL_SIZE" =~ ^[0-9]+$ ]]; then
              ATT_TOTAL_BYTES=$((ATT_TOTAL_BYTES + DL_SIZE))
            fi
          else
            log "WARNING: download-attachment failed for $TRACK_ID/$ATT_NAME — continuing without it"
          fi
        done
        ATTACHMENTS_JSON="$DOWNLOADED_JSON"
        DOWNLOADED_COUNT=$(echo "$ATTACHMENTS_JSON" | jq 'length' 2>/dev/null || echo "0")
        log "Downloaded $DOWNLOADED_COUNT/$INFO_COUNT attachment(s) for $TRACK_ID"
      fi
    else
      log "WARNING: get-attachment-info failed for $TRACK_ID (folder=$FOLDER_ID, msg=$MSG_ID); proceeding with no attachments"
    fi
  fi

  # build-bundle.mjs takes one combined JSON on stdin. Keeps the bundle
  # construction in Node where the policy.mjs functions live, instead of
  # duplicating the logic in `jq -n`.
  BUILD_INPUT=$(jq -n \
    --argjson pending "$ENTRY" \
    --argjson thread "$THREAD_JSON" \
    --argjson headers "$HEADERS_JSON" \
    --argjson state "$STATE_JSON" \
    --argjson attachments "$ATTACHMENTS_JSON" \
    --arg allowlist "$SUPPORT_ALLOWLIST" \
    --arg adminEmail "$ADMIN_EMAIL" \
    --arg oauthUserEmail "$OAUTH_USER_EMAIL" \
    --arg phase "$PHASE" \
    --arg linkedIssue "$LINKED_ISSUE" \
    '{
       pending: $pending,
       thread: $thread,
       headers: $headers,
       state: $state,
       linkedIssue: $linkedIssue,
       attachments: $attachments,
       config: {
         allowlist: $allowlist,
         adminEmail: $adminEmail,
         oauthUserEmail: $oauthUserEmail,
         phase: $phase
       }
     }')
  if ! BUNDLE=$(echo "$BUILD_INPUT" | node "$SCRIPT_DIR/lib/build-bundle.mjs" 2>>"$LOG_FILE"); then
    log "ERROR: build-bundle failed for $TRACK_ID"
    continue
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    # The bundle contains the customer's email body, sender address, and
    # full headers (PII). Print it to stdout so the operator running
    # --dry-run interactively can see it, but do NOT tee into LOG_FILE —
    # the rotating logs/support/*.log files are 0600 + 30-day retention but
    # we don't want PII persisted there. (Deferred from PR #335; this PR
    # is the Phase D rollout that triggers the deferral.)
    log "DRY-RUN: bundle for $TRACK_ID (printed to stdout only; not logged)"
    echo "$BUNDLE"
    continue
  fi

  # ── --auto-classify path ────────────────────────────────────────────────
  # Hand the prompt + bundle to `claude -p` and capture stdout. Claude is
  # constrained by the prompt + bundle.config.phase to only escalate or
  # spam-folder in Phase D — the prompt itself enforces this. We don't pipe
  # the bundle on real stdin because `claude -p` takes the prompt as an
  # argument and ignores stdin.
  PROMPT_FILE="$SCRIPT_DIR/support-agent-prompt.md"
  if [[ ! -f "$PROMPT_FILE" ]]; then
    log "ERROR: prompt file missing: $PROMPT_FILE"
    exit 1
  fi
  PROMPT_TEXT=$(cat "$PROMPT_FILE")
  CLAUDE_INPUT=$(printf '%s\n\n## Context bundle for this run\n\n```json\n%s\n```\n' \
    "$PROMPT_TEXT" "$BUNDLE")

  # Reply code and full message text for the escalation email, in case Claude
  # sends one. `zoho-cli send` adds both; Claude never handles the code.
  ESCALATION_MESSAGE_FILE="$ATTACHMENTS_TMP_DIR/escalation-message.txt"
  rm -f "$ESCALATION_MESSAGE_FILE"
  if ESCALATION_JSON=$(echo "$BUNDLE" | node "$SCRIPT_DIR/lib/escalation-reply.mjs" prepare \
      --state-file "$STATE_FILE" --message-file "$ESCALATION_MESSAGE_FILE" 2>>"$LOG_FILE"); then
    ESCALATION_CODE=$(echo "$ESCALATION_JSON" | jq -r '.code // empty')
  else
    # Claude doesn't copy the message itself, so without the file an
    # escalation email would arrive empty.
    log "WARNING: could not prepare the escalation email for $TRACK_ID; next tick retries"
    continue
  fi

  log "Invoking claude for $TRACK_ID (phase=$PHASE)"
  CLAUDE_OUTPUT_FILE=$(mktemp -t support-agent-out.XXXXXX)
  EXIT_CODE=0
  DRAFTO_ESCALATION_TO="$ADMIN_EMAIL" \
  DRAFTO_ESCALATION_CODE="$ESCALATION_CODE" DRAFTO_ESCALATION_MESSAGE_FILE="$ESCALATION_MESSAGE_FILE" \
  node "$SCRIPT_DIR/lib/run-claude.mjs" -p "$CLAUDE_INPUT" --dangerously-skip-permissions --no-chrome --strict-mcp-config \
      >"$CLAUDE_OUTPUT_FILE" 2>>"$LOG_FILE" || EXIT_CODE=$?
  if [[ $EXIT_CODE -eq 124 ]]; then
    log "WARNING: claude timed out (>${CLAUDE_CALL_TIMEOUT_SEC}s) for $TRACK_ID — skipping; next tick retries"
    rm -f "$CLAUDE_OUTPUT_FILE"
    continue
  elif [[ $EXIT_CODE -ne 0 ]]; then
    log "ERROR: claude exited non-zero ($EXIT_CODE) for $TRACK_ID"
    cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE" 2>/dev/null || true
    rm -f "$CLAUDE_OUTPUT_FILE"
    continue
  fi
  cat "$CLAUDE_OUTPUT_FILE" >>"$LOG_FILE"
  # The prompt instructs Claude to end with a single line:
  #   thread=<id> action=<x> issue=<n|->
  # The strict regex avoids false positives from mid-stream reasoning that
  # happens to start with `thread=` (e.g. quoting customer text), and
  # rejects partial/malformed lines so the action handler doesn't get a
  # half-parsed value.
  SUMMARY_LINE=$(grep -E '^thread=[^ ]+ action=[^ ]+ issue=[^ ]+$' "$CLAUDE_OUTPUT_FILE" | tail -1 || true)
  rm -f "$CLAUDE_OUTPUT_FILE"
  if [[ -z "$SUMMARY_LINE" ]]; then
    log "WARNING: no well-formed summary line returned by claude for $TRACK_ID"
    continue
  fi
  log "Claude summary: $SUMMARY_LINE"
  ACTION=$(echo "$SUMMARY_LINE" | sed -E 's/.*action=([^ ]+).*/\1/')

  # If Claude escalated (NeedsHuman), it should also have fired an admin
  # email per the prompt. Bump the cooldown cursor here so the next run
  # respects it. Phase-disallowed actions (auto-replied in Phase D,
  # filed-issue in Phase D/E) are treated as hard errors so an LLM
  # regression doesn't slip past the prompt's gate silently.
  case "$ACTION" in
    escalated)
      if ! node "$SCRIPT_DIR/lib/state-cli.mjs" bump-notification "$TRACK_ID" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "WARNING: state-cli bump-notification failed for $TRACK_ID"
      fi
      ;;
    spammed|noop|sync-comment|sync-state)
      : # No state change required at this stage.
      ;;
    auto-replied)
      if [[ "$PHASE" == "D" ]]; then
        log "ERROR: claude returned auto-replied under Phase D for $TRACK_ID — prompt phase gate violated"
        exit 1
      fi
      # Phase E+: bump rate-limit counters so the next run respects the
      # ≤3-per-thread / ≤5-per-sender / ≤100-per-day caps. Sender comes from
      # the list-pending entry's fromAddress (the latest message in the
      # thread). If sender resolution failed, log a warning and skip the bump
      # — the thread cap still works because TRACK_ID alone covers it.
      if [[ -z "$SENDER" ]]; then
        log "WARNING: no sender address for $TRACK_ID; skipping bump-counters"
      elif ! node "$SCRIPT_DIR/lib/state-cli.mjs" bump-counters "$TRACK_ID" "$SENDER" \
          --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
        log "WARNING: state-cli bump-counters failed for $TRACK_ID"
      fi
      ;;
    filed-issue)
      if [[ "$PHASE" =~ ^[DE]$ ]]; then
        log "ERROR: claude returned filed-issue under Phase $PHASE for $TRACK_ID — prompt phase gate violated"
        exit 1
      fi
      # Phase F+: Claude has already created the GitHub issue, replied to the
      # customer in-thread, applied the Drafto/Support/Issue/<n> label, and
      # moved the thread to Drafto/Support/Resolved.
      #
      # Persist the inbound sender against the issue number (ADR-0025) and
      # the Zoho route progress emails will use: the threadId when Zoho gave
      # the inbound message one (issue #422), plus always the inbound
      # messageId + subject (issue #658). All of it comes from the Zoho
      # list-pending entry, captured BEFORE invoking Claude, so it is the
      # authoritative source — nothing here is read back from the LLM-written
      # issue footer. A customer's first email has no threadId (Zoho assigns
      # none, and the acknowledgement reply does not return one), so the
      # messageId is that issue's only route: --comment-sync / --state-sync
      # reply to it, exactly as the acknowledgement did.
      ISSUE_NUM=$(echo "$SUMMARY_LINE" | sed -E 's/.*issue=([^ ]+).*/\1/')
      if [[ -n "$ISSUE_NUM" && "$ISSUE_NUM" != "-" && -n "$SENDER" ]]; then
        RECORD_ARGS=(record-filed-issue "$ISSUE_NUM" "$SENDER" "${THREAD_ID:-}")
        if [[ -n "$MSG_ID" ]]; then
          RECORD_ARGS+=(--message-id "$MSG_ID")
        fi
        if [[ -n "$SUBJECT" ]]; then
          RECORD_ARGS+=(--subject "$SUBJECT")
        fi
        if ! node "$SCRIPT_DIR/lib/state-cli.mjs" "${RECORD_ARGS[@]}" \
            --state-file "$STATE_FILE" >>"$LOG_FILE" 2>&1; then
          log "WARNING: state-cli record-filed-issue failed for issue $ISSUE_NUM ($TRACK_ID)"
        fi
        if [[ -z "${THREAD_ID:-}" && -z "$MSG_ID" ]]; then
          log "WARNING: issue $ISSUE_NUM was filed with neither a Zoho thread id nor a message id — progress emails cannot reach the customer until an operator runs state-cli set-issue-field"
        fi
      else
        log "WARNING: filed-issue but cannot record sender (issue=$ISSUE_NUM sender=${SENDER:-<empty>})"
      fi
      ;;
    customer-reply)
      if [[ "$PHASE" =~ ^[DE]$ ]]; then
        log "ERROR: claude returned customer-reply under Phase $PHASE for $TRACK_ID — prompt phase gate violated"
        exit 1
      fi
      # Phase F+: Claude detected a customer reply on a thread linked to a
      # filed issue (Drafto/Support/Issue/<n> label found on some message in
      # the thread), commented on the GH issue with the customer's text, and
      # labelled the new message so list-pending stops surfacing it. The only
      # bash-side state mutation — recording this thread as the issue's
      # route when it had none — already ran before Claude was invoked.
      ;;
    *)
      log "WARNING: unrecognised action '$ACTION' from claude for $TRACK_ID"
      ;;
  esac
done

if [[ "$LABEL_ONLY" -eq 1 && "$LABEL_FAILURES" -gt 0 ]]; then
  log "ERROR: $LABEL_FAILURES of $PENDING_COUNT label operations failed"
  exit 1
fi

log "=== support-agent run completed in $(( $(date +%s) - START_TIME ))s ==="
