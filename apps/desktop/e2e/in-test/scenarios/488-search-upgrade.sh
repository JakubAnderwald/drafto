#!/bin/bash
# In-Test scenario for #488 (PR #955): desktop search matches a note's visible
# text through the local-only notes.content_text column (schema v4, ADR-0110),
# debounced and capped at 50 results. The risky part is the upgrade: the first
# launch of the new build migrates the local database and backfills
# content_text with a raw UPDATE that must leave updated_at, _status and
# _changed alone, so no old note is re-sorted or pushed. Only an install over
# an older build exercises that, so this scenario starts on the old build and
# upgrades it to the In-Test build halfway through.
#
# Drives the installed TestFlight build against PRODUCTION with a throwaway
# account that it deletes at the end. Guide: docs/operations/macos-in-test-automation.md
#
#   bash scenarios/488-search-upgrade.sh --preflight     read-only checks
#   bash scenarios/488-search-upgrade.sh                 full run (~10 min; start it in Terminal)
#   bash scenarios/488-search-upgrade.sh --cleanup-only  delete the last run's account, restore network
#
# Before a full run:
#   - an OLDER build than the In-Test one must be installed and running (on the
#     Mac mini: 0.5.1 (109) for #488's build 110). Preflight checks it.
#   - the factory's device lane must be idle: the run takes the Mac offline twice.
# Halfway through, the run quits Drafto and waits for you to install the
# In-Test build from TestFlight's "Previous builds" list. Don't press TestFlight's
# Update button (it installs the newest build, which may not be this card's) and
# don't open Drafto yourself: the run opens it with the network off.
#
# The full run signs the app OUT of whatever account it is using (only when
# that account reads "Synced" with nothing pending) and leaves it on the login
# screen of the new build. Sign back in yourself afterwards.
set -uo pipefail

SCENARIO=488-search-upgrade
SCENARIO_TITLE="#488 desktop search after the upgrade to content_text"
QA_TAG=488
# The harness's card checks require the installed build to BE the In-Test
# build. This scenario needs an older one installed at the start, so it keeps
# the card's numbers for its own checks (scenario_preflight) and hands the
# harness none. Once the card has shipped, run it as a regression check with
# `ISSUE= PR= DRAFTO_TARGET_BUILD=<build> bash scenarios/488-search-upgrade.sh`.
CARD_ISSUE=${ISSUE-488}
CARD_PR=${PR-955}
ISSUE=
PR=
TARGET_BUILD=${DRAFTO_TARGET_BUILD:-}
FACTORY_DIR=${DRAFTO_FACTORY_DIR:-/Volumes/DraftoFactory/drafto-factory}
TOGGLES_NETWORK=1
# The first offline leg covers a cold launch, TestFlight's first-launch pages,
# the backfill and a dozen searches, so it outlasts net.sh's 120 s default.
NET_WATCHDOG_S=${NET_WATCHDOG_S:-420}
PRODUCTION_SUMMARY="  • signs the Drafto app out of its current account (only if it reads Synced, 0 pending)
  • signs up a throwaway account in the app (you get one \"New Drafto signup\" e-mail)
    and confirms its e-mail with SQL if prod asks for it
  • as that user: inserts 3 notebooks + 59 notes, then edits 2 notes from the app
  • quits Drafto and waits for YOU to install the In-Test build from TestFlight
    (Previous builds; not Update), then opens it with the network off
  • takes the network down TWICE, for about 3–4 minutes each (not the 30–60 s below);
    a watchdog restores it after ${NET_WATCHDOG_S} s at most"

# ── Scenario preflight (read-only; uses the harness's pf) ───────────────────

db_schema_version() { db_q "pragma user_version"; }

# The factory's device lane state (idle, running, …), empty when it can't be read. The
# offline legs take the whole Mac's network, emulator and simulator included.
device_lane_state() {
  [ -f "$FACTORY_DIR/scripts/lib/device-lane.mjs" ] || {
    echo "no-factory"
    return 0
  }
  (cd "$FACTORY_DIR" && perl -e 'alarm 20; exec @ARGV' node scripts/lib/device-lane.mjs status 2> /dev/null) |
    jq -r '.state // empty' 2> /dev/null
}

scenario_preflight() {
  local comments marker_build marker_sha head labels installed version status
  if [ -n "$CARD_ISSUE" ]; then
    comments=$(gh api "repos/$GH_REPO/issues/$CARD_ISSUE/comments" --paginate --jq '.[].body' 2> /dev/null)
    marker_build=$(grep -oE 'drafto-factory-intest-build:macos:[0-9]+' <<< "$comments" | tail -1 | cut -d: -f3)
    marker_sha=$(grep -oE 'drafto-factory-scenario-sha:[0-9a-f]{40}' <<< "$comments" | tail -1 | cut -d: -f2)
    labels=$(gh issue view "$CARD_ISSUE" --repo "$GH_REPO" --json labels -q '.labels[].name' 2> /dev/null)
    [ -n "$TARGET_BUILD" ] || TARGET_BUILD=$marker_build
    if [ -n "$CARD_PR" ]; then
      head=$(gh pr view "$CARD_PR" --repo "$GH_REPO" --json headRefOid -q .headRefOid 2> /dev/null)
      if [ -n "$head" ] && [ "$head" = "$marker_sha" ]; then
        pf ok "PR #$CARD_PR head ${head:0:12} = the commit the scenario was written for"
      else
        pf fail "PR #$CARD_PR head '${head:0:12}' ≠ scenario commit '${marker_sha:0:12}' — the card has moved on"
      fi
    fi
    grep -qx 'status:in-test' <<< "$labels" && pf ok "#$CARD_ISSUE is status:in-test" || pf fail "#$CARD_ISSUE is not status:in-test"
  fi
  installed=$(app_plist CFBundleVersion)
  if ! [[ "$TARGET_BUILD" =~ ^[0-9]+$ ]]; then
    pf fail "no target build: no drafto-factory-intest-build:macos marker on #${CARD_ISSUE:-?} and no DRAFTO_TARGET_BUILD"
  elif ! [[ "$installed" =~ ^[0-9]+$ ]]; then
    pf fail "can't read the installed Drafto build from $APP"
  elif [ "$installed" -lt "$TARGET_BUILD" ]; then
    pf ok "installed build $installed is older than the target build $TARGET_BUILD: the run upgrades it"
  else
    pf fail "installed build $installed is not older than the target build $TARGET_BUILD, so there's no upgrade to test. In TestFlight, install an older build from Previous builds first (that resets this Mac's local Drafto database)"
  fi
  version=$(db_schema_version)
  if [ "$version" = 3 ]; then
    pf ok "local database is at schema v3 (before content_text)"
  else
    pf fail "local database schema is '${version:-unreadable}', expected 3: the old build should be on v3"
  fi
  if [ -f "$FACTORY_DIR/scripts/lib/device-lane.mjs" ]; then
    status=$(device_lane_state)
    case $status in
      idle) pf ok "the factory's device lane is idle" ;;
      "") pf fail "couldn't read the device lane's state from $FACTORY_DIR, so going offline might break a run" ;;
      *) pf fail "the factory's device lane is '$status': going offline would break its run — wait for it to finish" ;;
    esac
  else
    pf info "no factory checkout at $FACTORY_DIR, so the device lane wasn't checked"
  fi
}

# shellcheck source=../lib/harness.sh
source "$(cd "$(dirname "$0")/.." && pwd)/lib/harness.sh" "$@"

OLD_BUILD=$(app_plist CFBundleVersion)
OLD_VERSION=$(app_plist CFBundleShortVersionString)
NB_Q="Quokka $RUN_TAG"
NB_OLD="Archive $RUN_TAG"
NB_BULK="Bulk $RUN_TAG"

# ── Helpers ─────────────────────────────────────────────────────────────────

db_unfilled() { db_q "select count(*) from notes where content is not null and content_text is null"; }
db_note_col() { db_q "select $2 from notes where title = '$1' limit 1"; }
# One line per note: id, updated_at, _status, _changed. The upgrade must leave
# every line as it was.
db_sync_snapshot() { db_q "select id, updated_at, _status, coalesce(_changed, '') from notes order by id"; }
# Server [id, updated_at] pairs. The server sets updated_at on every UPDATE
# (on_notes_updated), so a note pushed again shows a new value.
sb_snapshot() { sb_rest GET "notes?select=id,updated_at&order=id" | jq -c 'map([.id, .updated_at])'; }

search_open() { ax_has placeholder "Search notes..."; }
search_not_loading() { ! search_loading; }
search_closed() { ! search_open; }

# search_titles — the titles of the search results on screen, in order. Each
# result row is a direct child of the scroll area that follows the search field,
# labelled "<title>, <date>" (search-overlay.tsx).
# JQ_SEARCH_DEFS: the search field ($in) and its later siblings ($sibs). While a
# query runs, the loading spinner is the field's next sibling, so the result
# area is the first later sibling that is an AXScrollArea.
JQ_SEARCH_DEFS='def idx: split("/") | last | tonumber;
  def parent: split("/") | .[:-1] | join("/");
  . as $all
  | ($all | map(select(.placeholder == "Search notes...")) | first) as $in
  | (if $in == null then [] else
      $all | map(select((.path | parent) == ($in.path | parent) and (.path | idx) > ($in.path | idx)))
    end) as $sibs'
search_titles() {
  ax_dump | jq -r "$JQ_SEARCH_DEFS"'
    | ($sibs | map(select(.role == "AXScrollArea")) | sort_by(.path | idx) | first) as $area
    | if $area == null then empty else
        $all[]
        | select((.path | parent) == $area.path and .role != "AXScrollBar"
                 and (.desc | type) == "string" and .desc != "")
        | .desc | sub(", [^,]*[0-9][^,]*$"; "")
      end'
}
# The loading spinner (an ActivityIndicator, NSProgressIndicator) beside the field.
search_loading() {
  ax_dump | jq -e "$JQ_SEARCH_DEFS"' | any($sibs[]; .role == "AXProgressIndicator" or .role == "AXBusyIndicator")' > /dev/null
}

# search_for <query> — open search if needed, type the query, wait until the
# results stop changing, and set HITS (titles, one per line) and NHITS. Not
# RESULTS: lib/common.sh keeps the path of results.jsonl in that name.
search_for() {
  local q=$1 prev="" cur end
  search_open || press_until 4 search_open desc "Search" || return 1
  fill_field "Search notes..." "$q" placeholder || return 1
  # The query runs 300 ms after the last keystroke: wait for the spinner to go,
  # then for two identical reads.
  sleep 1
  if ! poll 10 search_not_loading; then
    log "   the search spinner was still up 10 s after typing '$q'"
    return 1
  fi
  end=$(($(date +%s) + 8))
  prev=$(search_titles)
  while [ "$(date +%s)" -lt "$end" ]; do
    sleep 0.7
    cur=$(search_titles)
    [ "$cur" = "$prev" ] && break
    prev=$cur
  done
  HITS=$prev
  NHITS=$(grep -c . <<< "$HITS")
  log "   search '$q' → $NHITS result(s)$([ "$NHITS" -gt 0 ] && printf ': %s' "$(head -5 <<< "$HITS" | paste -sd'|' -)")"
}

close_search() {
  search_open || return 0
  ax_focus placeholder "Search notes..." || true
  osascript -e 'tell application "System Events" to key code 53' # Escape
  poll 3 search_closed
}

# results_are <title…> — HITS is exactly these titles, in this order.
results_are() {
  local want
  want=$(printf '%s\n' "$@")
  [ "$HITS" = "$want" ]
}
results_has() { grep -qxF "$1" <<< "$HITS"; }
no_results() { [ "$NHITS" = 0 ] && ocr_has "No results found"; }
results_line() { printf '%s' "$(paste -sd'|' - <<< "$HITS")"; }

drafto_gone() { [ -z "$(drafto_pid)" ]; }

# offline_step_end <evidence> — PASS while the Mac is still offline, else WARN:
# the watchdog brought the network back, so a sync could have run mid-step.
offline_step_end() {
  # Past the watchdog's deadline the network is back, even if the first request after
  # a re-enable still times out and offline_now says otherwise.
  if [ $(($(date +%s) - LEG_T0)) -lt "$NET_WATCHDOG_S" ] && offline_now; then
    step_end PASS "$1; still offline $(($(date +%s) - LEG_T0)) s into the offline leg"
  else
    step_end WARN "$1; but the network was back $(($(date +%s) - LEG_T0)) s into the offline leg (watchdog ${NET_WATCHDOG_S} s), so a sync may have run"
  fi
}

# fail_quit <evidence> — fail while Drafto is quit: open it first, so the
# cleanup trap can sign the throwaway account out of it before deleting it.
fail_quit() {
  if drafto_gone; then
    { open_drafto_in_english "$APP" > /dev/null 2>&1 && poll 30 drafto_pid > /dev/null &&
      dismiss_testflight_notes 60 > /dev/null && poll 60 on_main_screen; } ||
      log "   could not reopen Drafto for the cleanup: open it and sign out of $QA_EMAIL by hand"
  fi
  fail_step "$1"
}

# go_offline [fail-function] — take the Mac offline, with a fresh watchdog flag
# per leg: net_off deletes the flag, and an earlier leg's watchdog (still
# sleeping) reads the same path, so a shared flag would let it bring the
# network back mid-leg.
LEG=0
go_offline() {
  local fail=${1:-fail_step}
  LEG=$((LEG + 1))
  NET_RESTORED_FLAG="$RUN_DIR/net-restored-$LEG"
  # --cleanup-only sources state.env before its net_on, so it touches this leg's
  # flag (the one its watchdog reads) instead of net.sh's default.
  printf 'NET_RESTORED_FLAG=%q\n' "$NET_RESTORED_FLAG" >> "$RUN_DIR/state.env"
  net_wait_idle 600 || "$fail" "a build or support run stayed active for 10 min; not taking the network down"
  # Read the device lane right before going offline: it may have started since preflight.
  local lane
  lane=$(device_lane_state)
  case $lane in
    idle | no-factory) ;;
    *) "$fail" "the factory's device lane is '${lane:-unreadable}': not taking the network down under it" ;;
  esac
  # The watchdog's clock starts inside net_off, so start the leg's clock just before it.
  LEG_T0=$(date +%s)
  net_off || "$fail" "could not disable the network services"
  poll 15 offline_now || "$fail" "Supabase still answers with the network services off"
}
offline_now() { ! curl -s -o /dev/null -m 3 -H @"$RUN_DIR/.hdr-anon" "$SB_URL/auth/v1/health"; }

# ── 0. Sign the current account out ─────────────────────────────────────────
step_begin 0 "Sign the current account out (only at Synced)"
# Signed out but left on Sign up (say, after a manual check): go back to Log in.
if on_signup_screen; then
  press_contains_until 3 on_login_screen "Already have an account" || fail_step "on the Sign up screen and could not get back to Log in"
fi
if on_login_screen; then
  step_end PASS "already on the login screen"
else
  settle 30 ||
    fail_step "sync status '$(sync_help)' with $(db_pending) pending local change(s) — not signing out (desktop sign-out wipes local data)"
  sign_out_via_menu || fail_step "could not sign out through the App menu (confirmation: ${SIGN_OUT_COPY:-unread}; a confirmation that warns of a loss is answered with Cancel)"
  step_end PASS "signed out at Synced with 0 pending (confirmation: $SIGN_OUT_COPY); login screen shown"
fi
sleep 2

# ── A1. Sign up and sign in ─────────────────────────────────────────────────
step_begin A1 "Sign up a throwaway account on the old build $OLD_VERSION ($OLD_BUILD)"
press_contains_until 2 on_signup_screen "Don't have an account" || fail_step "could not open the sign-up screen"
fill_field "Email" "$QA_EMAIL" || fail_step "could not fill the sign-up Email field"
fill_password "$QA_PASSWORD" || fail_step "could not fill the sign-up Password field"
SIGNED_UP=1
ax_press desc "Sign up" || fail_step "no Sign up button"
outcome=""
for attempt in 1 2; do
  if [ "$attempt" = 2 ]; then
    log "   sign-up submit had no effect; screen reads: $(ocr_text | redact)"
    # The form lost the password (see fill_password): fill it again before the retry.
    if password_rejected; then
      fill_password "$QA_PASSWORD" || fail_step "could not fill the sign-up Password field again"
    fi
    ax_press desc "Sign up"
  fi
  end=$(($(date +%s) + 12))
  while [ "$(date +%s)" -lt "$end" ]; do
    if on_main_screen; then
      outcome=active
      break 2
    fi
    if [ -n "$(sql_user_row)" ]; then
      outcome=created
      break 2
    fi
    sleep 2
  done
done
[ -n "$outcome" ] || fail_step "Sign up created no account; screen reads: $(ocr_text | redact)"
# Prod asks for e-mail confirmation: stand in for the link with scoped SQL. The app
# isn't signed in until A2b, after the seed (see there).
row=$(sql_user_row)
[ -n "$(jq -r '.email_confirmed_at // empty' <<< "$row")" ] ||
  sb_sql "update auth.users set email_confirmed_at = now() where email = '$QA_EMAIL' and email_confirmed_at is null returning id" > /dev/null ||
  fail_step "could not confirm the e-mail"
sb_login || fail_step "GoTrue login as the throwaway account failed: $SB_LOGIN_ERR"
QA_UID=$SB_UID
printf 'QA_UID=%q\n' "$QA_UID" >> "$RUN_DIR/state.env"
step_end PASS "account created ($outcome after sign-up), e-mail confirmed; user $QA_UID"

# ── A2. Seed ────────────────────────────────────────────────────────────────
step_begin A2 "Seed 3 notebooks and 59 notes as the user, with fixed past dates"
# Every block carries BlockNote's structural keys (type, props with textColor,
# backgroundColor, textAlignment, children), as the editors write them. The
# dates are explicit (the server only sets updated_at on UPDATE), so the order
# is known and any later push shows up as a new updated_at.
NOW=$(date +%s)
iso() { date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; }
mk_nb() {
  sb_rest POST notebooks "$(jq -nc --arg n "$1" --arg u "$QA_UID" '{name: $n, user_id: $u}')" | jq -r '.[0].id // empty'
}
NB_Q_ID=$(mk_nb "$NB_Q")
NB_OLD_ID=$(mk_nb "$NB_OLD")
NB_BULK_ID=$(mk_nb "$NB_BULK")
[ -n "$NB_Q_ID" ] && [ -n "$NB_OLD_ID" ] && [ -n "$NB_BULK_ID" ] || fail_step "notebook inserts failed"
notes=$(jq -nc --arg u "$QA_UID" --arg q "$NB_Q_ID" --arg o "$NB_OLD_ID" --arg b "$NB_BULK_ID" \
  --arg a_at "$(iso $((NOW - 7200)))" --arg b_at "$(iso $((NOW - 3600)))" \
  --arg f_at "$(iso $((NOW - 864000)))" --arg l_at "$(iso $((NOW - 777600)))" \
  --argjson bulk0 $((NOW - 2592000)) '
  def props: {textColor: "default", backgroundColor: "default", textAlignment: "left"};
  def para($id; $t): {id: $id, type: "paragraph", props: props,
                      content: [{type: "text", text: $t, styles: {}}], children: []};
  def note($nb; $title; $content; $at): {user_id: $u, notebook_id: $nb, title: $title,
                                          content: $content, created_at: $at, updated_at: $at};
  [ note($q; "Search A"; [para("a1"; "Quarterly numbers about zebrafish")]; $a_at),
    note($q; "Search B"; [para("b1"; "This paragraph explains the default settings")]; $b_at),
    note($o; "Field notes"; [para("f1"; "Saw an okapi near the river")]; $f_at),
    note($o; "Link note"; [{id: "l1", type: "paragraph", props: props, children: [],
      content: [{type: "text", text: "Read the report ", styles: {}},
                {type: "link", href: "https://example.com/capybara-report",
                 content: [{type: "text", text: "here", styles: {}}]}]}]; $l_at) ]
  + [ range(1; 56) as $i
      | note($b; "Bulk note \($i)"; [para("k\($i)"; "Bulk body \($i)")];
             ($bulk0 + $i * 60 | todate)) ]')
resp=$(sb_rest POST notes "$notes") || fail_step "seed notes insert failed: $(head -c 300 <<< "$resp")"
[ "$(sb_count notes)" = 59 ] || fail_step "server has $(sb_count notes) notes after seeding, expected 59"
FIELD_ID=$(jq -r 'map(select(.title == "Field notes")) | first | .id' <<< "$resp")
step_end PASS "server has 3 notebooks / 59 notes: Search A, Search B ($NB_Q), Field notes, Link note ($NB_OLD), Bulk note 1–55 ($NB_BULK)"

# ── A2b. Sign the app in after the seed ─────────────────────────────────────
step_begin A2b "Sign the old build in, so its first sync is a full pull"
# The seed's dates are in the past, and a pull asks only for rows with
# updated_at after the last one (fetchTable in src/db/sync.ts), so a device that
# synced before the seed would never see it. If the app signed straight in at
# sign-up (and synced the empty account), sign it out: desktop sign-out resets
# the local database, so the next sign-in pulls everything.
fresh=yes
if on_main_screen; then
  fresh=no
  settle 30 || fail_step "the empty account never read Synced (now '$(sync_help)')"
  sign_out_via_menu || fail_step "could not sign the empty account out (confirmation: ${SIGN_OUT_COPY:-unread})"
fi
if ! on_login_screen; then
  press_contains_until 2 on_login_screen "Back to login" ||
    press_contains_until 2 on_login_screen "Already have an account" ||
    fail_step "could not get to the login screen; screen reads: $(ocr_text | redact)"
fi
[ -z "$(db_last_pulled)" ] || fail_step "the local database already has a lastPulledAt before signing in"
log_in on_main_screen || fail_step "main window did not open after logging in; screen reads: $(ocr_text | redact)"
step_end PASS "logged in on a database with no lastPulledAt (signed in at sign-up and signed out first: $([ "$fresh" = no ] && echo yes || echo no))"

# ── A3. Sync on the old build ───────────────────────────────────────────────
step_begin A3 "The old build pulls the seed"
has_59() { [ "$(db_count notes)" = 59 ]; }
focus_away_and_back
poll 60 has_59 || fail_step "local DB has $(db_count notes) notes after 60 s, expected 59"
settle 45 || fail_step "indicator never settled on Synced (now '$(sync_help)')"
[ "$(db_schema_version)" = 3 ] || fail_step "local schema is $(db_schema_version) on the old build, expected 3"
BASE_LOCAL=$(db_sync_snapshot)
BASE_SERVER=$(sb_snapshot)
printf '%s\n' "$BASE_LOCAL" > "$RUN_DIR/baseline-local.txt"
printf '%s\n' "$BASE_SERVER" > "$RUN_DIR/baseline-server.json"
[ "$(jq length <<< "$BASE_SERVER")" = 59 ] || fail_step "could not read the server baseline"
step_end PASS "59 notes local, Synced, 0 pending, schema v3; baselines of local updated_at/_status/_changed and server updated_at saved"

# ── B1. The bug on the old build (control) ──────────────────────────────────
step_begin B1 "Control: the old build matches the raw JSON"
search_for "textColor" || fail_step "could not search"
n_tc=$NHITS
search_for "paragraph" || fail_step "could not search"
a_in_par=no
results_has "Search A" && a_in_par=yes
close_search
if [ "$n_tc" -gt 0 ] && [ "$a_in_par" = yes ]; then
  step_end PASS "old build: 'textColor' lists $n_tc notes and 'paragraph' lists Search A, which doesn't show either word — the oracle sees the bug"
else
  step_end WARN "old build did not show the bug as expected ('textColor' → $n_tc results, Search A in 'paragraph': $a_in_par), so the checks below can't prove a change"
fi

# ── U1. Upgrade ─────────────────────────────────────────────────────────────
step_begin U1 "Quit the old build and install build $TARGET_BUILD from TestFlight"
settle 30 || fail_step "not Synced before quitting (now '$(sync_help)', $(db_pending) pending)"
osascript -e 'tell application "Drafto" to quit' > /dev/null 2>&1
poll 30 drafto_gone || fail_step "Drafto did not quit"
{
  echo
  echo "  ┌──────────────────────────────────────────────────────────────────────────────"
  echo "  │ ACTION NEEDED: install Drafto build $TARGET_BUILD from TestFlight."
  echo "  │   TestFlight → Drafto → Previous builds → the build numbered ($TARGET_BUILD) → Install."
  echo "  │   Don't press Update: it installs the newest build, which may not be this card's."
  echo "  │   Don't open Drafto: this run opens it with the network off."
  echo "  │ Waiting up to 20 minutes for $APP to become build ${TARGET_BUILD}…"
  echo "  └──────────────────────────────────────────────────────────────────────────────"
  echo
} >&2
open -a TestFlight > /dev/null 2>&1 || true
installed=""
end=$(($(date +%s) + 1200))
while [ "$(date +%s)" -lt "$end" ]; do
  installed=$(app_plist CFBundleVersion)
  [ "$installed" = "$TARGET_BUILD" ] && break
  if [ -n "$installed" ] && [ "$installed" != "$OLD_BUILD" ]; then
    fail_quit "build $installed was installed, not $TARGET_BUILD — reinstall the old build to try again"
  fi
  sleep 5
done
[ "$installed" = "$TARGET_BUILD" ] || fail_quit "build $TARGET_BUILD was not installed within 20 minutes"
sleep 5
LAUNCHED_ONLINE=no
if ! drafto_gone; then
  LAUNCHED_ONLINE=yes
  log "   Drafto was opened before the run took the network off; quitting it (the upgrade already ran online)"
  osascript -e 'tell application "Drafto" to quit' > /dev/null 2>&1
  poll 30 drafto_gone || fail_quit "Drafto did not quit"
fi
step_end PASS "$APP is build $TARGET_BUILD (was $OLD_BUILD); opened before the offline launch: $LAUNCHED_ONLINE"

# ── C1. First launch, offline ───────────────────────────────────────────────
step_begin C1 "First launch of build $TARGET_BUILD with the network off: still signed in, notes intact"
go_offline fail_quit
open_drafto_in_english "$APP" || fail_step "open $APP failed"
poll 30 drafto_pid > /dev/null || fail_step "Drafto did not start"
pages=$(dismiss_testflight_notes 60) || fail_step "Drafto has no window after TestFlight's first-launch pages: $pages"
[ -z "$pages" ] || log "$pages"
poll 60 on_main_screen || fail_step "the main window did not open offline; screen reads: $(ocr_text | redact)"
ensure_front
wait_help 20 '^Offline$' || log "   indicator reads '$(sync_help)', not Offline"
help_now=$(sync_help)
schema=$(db_schema_version)
count=$(db_count notes)
[ "$schema" = 4 ] || fail_step "local schema is '$schema' after the upgrade, expected 4"
[ "$count" = 59 ] || fail_step "local DB has $count notes after the upgrade, expected 59"
if [ "$LAUNCHED_ONLINE" = yes ]; then
  step_end WARN "main window offline, schema v4, 59 notes — but the build had been opened online first, so this wasn't its first launch"
elif [ "$help_now" = Offline ]; then
  step_end PASS "main window opened offline, signed in, indicator Offline; schema v3 → v4; 59 notes"
else
  step_end WARN "main window opened offline with schema v4 and 59 notes, but the indicator read '$help_now', not Offline"
fi

# ── C2. Backfill ────────────────────────────────────────────────────────────
step_begin C2 "The backfill fills content_text and leaves dates and sync state alone"
backfilled() { [ "$(db_unfilled)" = 0 ]; }
poll 30 backfilled || fail_step "$(db_unfilled) note(s) still have no content_text 30 s after launch"
a_text=$(db_note_col "Search A" content_text)
l_text=$(db_note_col "Link note" content_text)
[ "$a_text" = "Quarterly numbers about zebrafish" ] || fail_step "Search A's content_text is '$a_text'"
[[ "$l_text" != *capybara* ]] && [[ "$l_text" == *"Read the report"* ]] || fail_step "Link note's content_text is '$l_text' (the link's URL must not be in it)"
AFTER_LOCAL=$(db_sync_snapshot)
printf '%s\n' "$AFTER_LOCAL" > "$RUN_DIR/after-upgrade-local.txt"
if [ "$AFTER_LOCAL" != "$BASE_LOCAL" ]; then
  diff <(printf '%s\n' "$BASE_LOCAL") <(printf '%s\n' "$AFTER_LOCAL") > "$RUN_DIR/upgrade-diff.txt"
  fail_step "the upgrade changed $(grep -c '^>' "$RUN_DIR/upgrade-diff.txt") note row(s)' updated_at/_status/_changed (diff in upgrade-diff.txt): they would re-sort and push"
fi
[ "$(db_pending)" = 0 ] || fail_step "$(db_pending) local change(s) pending after the upgrade"
offline_step_end "all 59 notes have content_text; Search A's is its visible text; the link's URL isn't in Link note's; updated_at, _status and _changed identical to before the upgrade for all 59; 0 pending"

# ── C3. Offline searches: visible text only ─────────────────────────────────
step_begin C3 "Offline: body words find their notes; structure, keys and URLs find nothing"
search_for "okapi" || fail_step "could not search"
results_are "Field notes" || fail_step "'okapi' (an old note's body word) → $(results_line), expected Field notes"
search_for "zebrafish" || fail_step "could not search"
results_are "Search A" || fail_step "'zebrafish' → $(results_line), expected Search A"
search_for "paragraph" || fail_step "could not search"
results_are "Search B" || fail_step "'paragraph' → $(results_line), expected only Search B"
search_for "default" || fail_step "could not search"
results_are "Search B" || fail_step "'default' → $(results_line), expected only Search B"
search_for "textColor" || fail_step "could not search"
no_results || fail_step "'textColor' → $NHITS result(s) ($(results_line)), expected No results found"
search_for "capybara" || fail_step "could not search"
no_results || fail_step "'capybara' (only in a link's URL) → $(results_line), expected No results found"
offline_step_end "'okapi' → Field notes; 'zebrafish' → Search A; 'paragraph' and 'default' → Search B only; 'textColor' and 'capybara' → No results found"

# ── C4. Title, notebook name, order ─────────────────────────────────────────
step_begin C4 "Offline: title and notebook-name matches, newest first"
search_for "Search B" || fail_step "could not search"
results_are "Search B" || fail_step "'Search B' → $(results_line), expected Search B"
search_for "$NB_Q" || fail_step "could not search"
results_are "Search B" "Search A" || fail_step "'$NB_Q' → $(results_line), expected Search B then Search A"
offline_step_end "title search finds Search B; the notebook-name search lists Search B above Search A"

# ── C5. Cap at 50 ───────────────────────────────────────────────────────────
step_begin C5 "Offline: a 55-note notebook's name returns the newest 50"
search_for "$NB_BULK" || fail_step "could not search"
first=$(head -1 <<< "$HITS")
last=$(tail -1 <<< "$HITS")
[ "$NHITS" = 50 ] || fail_step "'$NB_BULK' → $NHITS results, expected 50"
[ "$first" = "Bulk note 55" ] && [ "$last" = "Bulk note 6" ] || fail_step "results run from '$first' to '$last', expected Bulk note 55 to Bulk note 6"
for i in 1 2 3 4 5; do
  results_has "Bulk note $i" && fail_step "the oldest notes should be cut, but Bulk note $i is listed"
done
close_search
offline_step_end "50 results, Bulk note 55 → Bulk note 6; notes 1–5 cut"

# ── D1. Back online: nothing pushed ─────────────────────────────────────────
step_begin D1 "Back online: the upgrade pushed nothing"
net_on || fail_step "could not re-enable the network"
net_wait_online 60 || fail_step "Supabase unreachable after re-enabling the network"
focus_away_and_back
sleep 3
settle 60 || fail_step "indicator never settled on Synced (now '$(sync_help)', $(db_pending) pending)"
AFTER_SERVER=$(sb_snapshot)
printf '%s\n' "$AFTER_SERVER" > "$RUN_DIR/after-upgrade-server.json"
# Pairs on the server now that weren't in the baseline: a pushed note's
# updated_at moved (the server's on_notes_updated trigger sets it).
changed=$(jq -n --argjson a "$BASE_SERVER" --argjson b "$AFTER_SERVER" \
  '[$b[] as $x | select(any($a[]; . == $x) | not)] | length')
[ "$(jq length <<< "$AFTER_SERVER")" = 59 ] || fail_step "the server has $(jq length <<< "$AFTER_SERVER") notes, expected 59"
[ "$changed" = 0 ] || fail_step "$changed note(s) have a new server updated_at after the upgrade: they were pushed"
[ "$(db_sync_snapshot)" = "$BASE_LOCAL" ] || fail_step "local updated_at/_status/_changed changed after the first online sync"
step_end PASS "Synced; all 59 notes keep their server updated_at (nothing pushed) and their local dates and sync state"

# ── E1. Offline edits keep content_text in step ─────────────────────────────
step_begin E1 "Offline: rename an old note; its body stays searchable"
go_offline
wait_help 20 '^Offline$' || log "   indicator reads '$(sync_help)', not Offline"
field_row() { ax_has desc "Field notes"; }
press_until 5 field_row desc "$NB_OLD" || fail_step "could not open notebook '$NB_OLD'"
# The open note's title field: the editor's TextInput with placeholder "Untitled".
field_notes_open() { ax_dump | jq -e 'any(.[]; .placeholder == "Untitled" and .value == "Field notes")' > /dev/null; }
press_until 5 field_notes_open desc "Field notes" || fail_step "could not open Field notes"
fill_field "Untitled" "Field notes mac" placeholder || fail_step "could not type the new title"
renamed() { [ "$(db_q "select title from notes where id = '$FIELD_ID'")" = "Field notes mac" ]; }
poll 10 renamed || fail_step "the new title never reached the local DB"
f_text=$(db_q "select content_text from notes where id = '$FIELD_ID'")
[[ "$f_text" == *okapi* ]] || fail_step "after the rename, Field notes' content_text is '$f_text' (a stale record wrote it back?)"
search_for "okapi" || fail_step "could not search"
results_are "Field notes mac" || fail_step "'okapi' → $(results_line) after the rename, expected Field notes mac"
close_search
offline_step_end "renamed offline; content_text still '$f_text'; 'okapi' finds Field notes mac"

step_begin E2 "Offline: a new note's text is searchable, and replacing a word updates it"
search_b_row() { ax_has desc "Search B"; }
press_until 5 search_b_row desc "$NB_Q" || fail_step "could not open notebook '$NB_Q'"
NOTES_BEFORE=$(db_count notes)
note_added() { [ "$(db_count notes)" -gt "$NOTES_BEFORE" ]; }
press_until 6 note_added id new-note-button || press_until 6 note_added desc "New note" ||
  fail_step "New note did not create a note"
poll 10 editor_present || fail_step "the note editor did not open"
sleep 1
type_marker "pelican" || fail_step "the typed text never reached the local DB"
NEW_ID=$(db_q "select id from notes where content like '%pelican%' limit 1")
has_text() { [[ "$(db_q "select content_text from notes where id = '$NEW_ID'")" == *"$1"* ]]; }
poll 5 has_text pelican || fail_step "the new note's content_text lacks 'pelican'"
search_for "pelican" || fail_step "could not search"
results_are "Untitled" || fail_step "'pelican' → $(results_line), expected the new Untitled note"
close_search
poll 5 editor_present || fail_step "the editor is gone after closing search"
click_editor_end || fail_step "could not focus the editor"
osascript -e 'tell application "System Events" to keystroke "a" using command down'
sleep 0.3
printf 'first flamingo' | pbcopy
osascript -e 'tell application "System Events" to keystroke "v" using command down'
replaced() { has_text flamingo && ! has_text pelican; }
poll 10 replaced || fail_step "content_text after the replace is '$(db_q "select content_text from notes where id = '$NEW_ID'")'"
clear_clipboard
search_for "flamingo" || fail_step "could not search"
results_are "Untitled" || fail_step "'flamingo' → $(results_line), expected the new note"
search_for "pelican" || fail_step "could not search"
no_results || fail_step "'pelican' → $(results_line) after the replace, expected No results found"
close_search
offline_step_end "new note: 'pelican' found; after replacing it, 'flamingo' found and 'pelican' → No results found"

# ── E3. Back online ─────────────────────────────────────────────────────────
step_begin E3 "Back online: the edits sync; untouched notes still aren't pushed"
net_on || fail_step "could not re-enable the network"
net_wait_online 60 || fail_step "Supabase unreachable after re-enabling the network"
focus_away_and_back
poll_synced 60 flamingo || fail_step "not Synced with the replaced text on the server within 60 s (now '$(sync_help)')"
srv_title=$(sb_rest GET "notes?select=title&id=eq.$FIELD_ID" | jq -r '.[0].title // empty')
[ "$srv_title" = "Field notes mac" ] || fail_step "server title of Field notes is '$srv_title'"
sb_has_marker pelican && fail_step "the server still has 'pelican'"
FINAL_SERVER=$(sb_snapshot)
# Seeded notes other than the renamed one that are missing from the server or
# whose updated_at moved: every baseline pair but Field notes' must still be there.
changed=$(jq -n --argjson a "$BASE_SERVER" --argjson b "$FINAL_SERVER" --arg f "$FIELD_ID" \
  '[$a[] as $x | select($x[0] != $f and (any($b[]; . == $x) | not))] | length')
[ "$changed" = 0 ] || fail_step "$changed seeded note(s) other than Field notes are missing from the server or got a new updated_at"
step_end PASS "Synced in ${ELAPSED}s; the server has 'Field notes mac' and 'first flamingo', not 'pelican'; the other 58 seeded notes keep their updated_at"

RUN_COMPLETE=1
log "All steps done. Cleanup signs the throwaway account out and deletes it; then sign back in to your own account on build $TARGET_BUILD."
