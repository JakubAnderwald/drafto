#!/bin/bash
# One-shot, idempotent factory label bootstrap.
#
# Usage: scripts/setup-factory-labels.sh [--repo <owner/name>]
#
# Defaults to JakubAnderwald/drafto. Re-running is safe: existing labels are
# updated in place via `gh label create --force` (which upserts colour +
# description), missing labels are created.
#
# These labels back the dark-factory state machine documented in
# docs/features/dark-factory.md and ADR-0026. The status:* set mirrors the
# Project v2 Status field (the agent writes them as transition side-effects);
# parity:* and migration-approved are operator gates; factory-pause and
# factory-failure are kill-switch / failure-trap signals; driver:interactive
# marks a card an interactive session owns (ADR-0091); factory-oversize
# flags a plan whose size estimate suggests a split (ADR-0083);
# oversize-approved lets such a card be implemented as-is (ADR-0103);
# release-train marks the production release train's Release issue, and
# prod-migrated is its migration gate;
# factory-split marks a card the factory split into sub-cards (ADR-0104); and
# factory-followup marks an issue a factory stage proposed and the factory
# filed (ADR-0114).

set -euo pipefail

REPO="JakubAnderwald/drafto"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      REPO="$2"
      shift 2
      ;;
    -h|--help)
      # The header comment: line 2 up to the first blank line.
      awk 'NR > 1 && /^$/ { exit } NR > 1' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: gh CLI not found on PATH" >&2
  exit 1
fi

# Schema: name|color|description. Colours are deliberately spread along the
# lifecycle (cool → warm → green) so the board reads at a glance.
LABELS=(
  # Lifecycle (mirrored from Project v2 Status). Backlog has no label —
  # it's the implicit "no status:* set" state.
  "status:ready|0E8A16|Spec complete; factory may plan."
  "status:planning|1D76DB|Factory is reading the issue and writing a plan."
  "status:plan-review|5319E7|Plan posted as a comment; awaiting human approval."
  "status:in-progress|FBCA04|Plan approved; factory is implementing."
  "status:in-review|0052CC|PR open; factory monitoring CI and review comments."
  "status:testing|F9A825|Factory is running automated verification before In Test."
  "status:in-test|006B75|Vercel preview ready; awaiting human approval to ship."
  "status:approved|0E8A16|Approved for release; factory will merge + dispatch."
  "status:on-beta|D4C5F9|Merged; waiting for the release train to ship it to production."
  "status:releasing|F9D0C4|Release train approved; the stores and drafto.eu are rolling out."
  "status:released|2E7D32|Merged + beta channels dispatched (Phase D); with the release train on, live in production."
  "status:done|0E8A16|Final acceptance from reporter; issue closed."
  "status:blocked|B60205|Spec incomplete, retry budget exhausted, or hard gate."

  # Operator gates.
  "factory-pause|D93F0B|Global kill switch — factory exits early when set."
  "driver:interactive|5319E7|An interactive Claude Code session owns this card; the factory skips it (ADR-0091)."
  "migration-approved|0052CC|Authorises merging this PR's migration SQL as it is when added; an SQL edit removes it."
  "hosted-config-applied|0052CC|Operator applied this PR's supabase/config.toml changes to dev and prod."
  "factory-device-run|0E8A16|Run the device lane (Android emulator + iOS simulator) on this card's PR head now (ADR-0106)."
  "oversize-approved|0052CC|Lets the factory implement this oversize card as-is, without a split (ADR-0103)."
  "factory-failure|B60205|Filed by the factory failure trap when a run errors out."

  # Release train (FACTORY_TRAIN). release-train marks the Release issue,
  # which every factory mode skips like a card under factory-pause; on it,
  # Approved means production approval. prod-migrated is the operator's word
  # that the train's migrations are already pushed to the prod database.
  "release-train|5319E7|A Release issue: the production release train; the factory never merges it as a card."
  "prod-migrated|0052CC|Operator pushed this release train's migrations to the prod database."

  # Planning signals — set and cleared by the factory from the plan's size
  # estimate (ADR-0083), and set when it files a split (ADR-0104).
  "factory-oversize|E99695|The plan estimates 1,500+ added lines (FACTORY_PLAN_OVERSIZE_LINES); consider a split."
  "factory-split|C2E0C6|Split into sub-cards on the operator's /split comment (ADR-0104); parked in Backlog."
  "factory-followup|BFD4F2|Filed by a factory stage as a follow-up to another card (ADR-0114); waits in Backlog."

  # Parity overrides — set by the operator to disable the cross-platform
  # parity check for legitimate single-platform work.
  "parity:web-only|C5DEF5|Skip cross-platform parity check (web-only feature)."
  "parity:mobile-only|C5DEF5|Skip cross-platform parity check (mobile-only feature)."
  "parity:desktop-only|C5DEF5|Skip cross-platform parity check (desktop-only feature)."
  "parity:infra-only|C5DEF5|Skip parity check; change touches no app platform (scripts/docs/CI)."
)

echo "Bootstrapping factory labels on $REPO ($(date '+%Y-%m-%d %H:%M:%S'))"
for entry in "${LABELS[@]}"; do
  IFS='|' read -r name color description <<<"$entry"
  if gh label create "$name" --repo "$REPO" --color "$color" --description "$description" --force >/dev/null 2>&1; then
    echo "  ok   $name"
  else
    echo "  FAIL $name" >&2
    exit 1
  fi
done
echo "Done."
