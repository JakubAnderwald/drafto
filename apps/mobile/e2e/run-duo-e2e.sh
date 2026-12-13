#!/bin/bash
# iPhone Duo fold / unfold E2E (issue #940, ADR-0119).
#
# Edits a note on the iPhone Duo simulator across a fold and an unfold, and
# checks after every posture change that the app still shows the same note
# with its text (no reload) and fills the display it is on.
#
#   1. folded, outer display: sign in, create a note, type a line
#      (ios-only/11-duo-fold.yaml, phase start)
#   2. unfold: the inner display held upright (951×669 pt), then turned
#      (669×951 pt); Maestro asserts the note and its text are still there
#      (phase unfolded)
#   3. fold again: type another line, it saves, back to the list (phase folded)
#
# After each step it screenshots the display in use with `simctl io
# --display` and runs the `fills-screen` check from
# scripts/lib/maestro-layout-checks.mjs: black bars at any edge (an app built
# with an iOS SDK older than 27.1 is letterboxed on the inner display) fail
# the run. The screenshots are kept for the In Test report.
#
# Maestro drives the outer display only (on the inner one its taps miss), so
# the flow types only while folded. The fold itself is DeviceHub's posture
# control, through e2e/duo-sim.sh (simctl has none).
#
# Usage: bash apps/mobile/e2e/run-duo-e2e.sh
#   DUO_UDID   the iPhone Duo simulator (default: the first available one)
#   OUT_DIR    where screenshots go (default apps/mobile/build/duo-e2e/<run id>)
#
# Prerequisites:
#   - Xcode 27.1+ with the iOS 27.1+ simulator runtime (the Duo needs it):
#     Xcode → Settings → Components, or `xcodebuild -downloadPlatform iOS`
#   - a debug build of Drafto installed on the Duo, with Metro running
#     (docs/architecture/testing.md → Mobile debug builds), open in DeviceHub
#   - Maestro; Accessibility access for this terminal (for DeviceHub)
#   - apps/web/.env.local with E2E_TEST_EMAIL / E2E_TEST_PASSWORD
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MOBILE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$MOBILE_DIR/../.." && pwd)"
FLOW="$SCRIPT_DIR/ios-only/11-duo-fold.yaml"
DUO_SIM="$SCRIPT_DIR/duo-sim.sh"
CHECKS="$REPO_ROOT/scripts/lib/maestro-layout-checks.mjs"
APP_ID="eu.drafto.mobile"

OUTER_SIZES="1398x2034"
INNER_UPRIGHT_SIZE="2853x2007"
INNER_TURNED_SIZE="2007x2853"

MAESTRO="${MAESTRO:-$(command -v maestro || echo "$HOME/.maestro/bin/maestro")}"
[ -x "$MAESTRO" ] || {
  echo "ERROR: maestro not found on PATH or in ~/.maestro/bin" >&2
  exit 1
}

UDID="${DUO_UDID:-$(xcrun simctl list devices available -j |
  node -e 'const d=Object.values(JSON.parse(require("fs").readFileSync(0)).devices).flat().find(x=>x.name==="iPhone Duo");process.stdout.write(d?d.udid:"")')}"
[ -n "$UDID" ] || {
  echo "ERROR: no 'iPhone Duo' simulator. It needs the iOS 27.1+ simulator runtime:" >&2
  echo "  xcodebuild -downloadPlatform iOS   (or Xcode → Settings → Components)" >&2
  exit 1
}
# DeviceHub knows a device only by its window name ("<name> – iOS 27.2"), so
# the controls below need the selected simulator's name, and it must be unique.
DUO_NAME="$(xcrun simctl list devices available -j | UDID="$UDID" node -e '
const all = Object.values(JSON.parse(require("fs").readFileSync(0)).devices).flat();
const me = all.find((x) => x.udid === process.env.UDID);
if (!me) process.exit(3);
if (all.filter((x) => x.name === me.name).length > 1) { process.stdout.write(me.name); process.exit(4); }
process.stdout.write(me.name);
')" || {
  case $? in
  3) echo "ERROR: no available simulator with UDID $UDID" >&2 ;;
  4) echo "ERROR: more than one simulator is named '$DUO_NAME'; DeviceHub can't tell them apart. Rename one (xcrun simctl rename)." >&2 ;;
  *) echo "ERROR: couldn't read the simulator list" >&2 ;;
  esac
  exit 1
}
xcrun simctl bootstatus "$UDID" -b > /dev/null
xcrun simctl get_app_container "$UDID" "$APP_ID" > /dev/null 2>&1 || {
  echo "ERROR: Drafto isn't installed on the Duo ($UDID). Install a debug build first." >&2
  exit 1
}

# The screen ID simctl gives the display with this pixel size (portrait).
display_id() {
  xcrun simctl io "$UDID" enumerate 2> /dev/null | awk -v want="$1" '
    /Screen ID:/ { id = $3 }
    /Pixel Size:/ { gsub(/[{},]/, ""); if ($3 "x" $4 == want) { print id; exit } }'
}
OUTER_DISPLAY="$(display_id 1398x2034)"
INNER_DISPLAY="$(display_id 2007x2853)"
[ -n "$OUTER_DISPLAY" ] && [ -n "$INNER_DISPLAY" ] || {
  echo "ERROR: couldn't find the Duo's outer and inner displays in 'simctl io enumerate'." >&2
  exit 1
}

RUN_ID="$(date +%s)"
OUT_DIR="${OUT_DIR:-$MOBILE_DIR/build/duo-e2e/$RUN_ID}"
mkdir -p "$OUT_DIR"

set -a
# shellcheck source=/dev/null
source "$REPO_ROOT/apps/web/.env.local"
set +a
# Maestro hands MAESTRO_* variables to flows; the password stays off `ps`.
export MAESTRO_E2E_TEST_PASSWORD="${E2E_TEST_PASSWORD:-}"
unset E2E_TEST_PASSWORD

STEP=0
FAILED=0

run_phase() {
  echo "→ Maestro: phase $1"
  "$MAESTRO" --device "$UDID" test "$FLOW" \
    -e RUN_ID="$RUN_ID" -e DUO_PHASE="$1" -e E2E_TEST_EMAIL="${E2E_TEST_EMAIL:-}"
}

# check_display <name> <display id> <accepted sizes>
check_display() {
  STEP=$((STEP + 1))
  local png
  png="$OUT_DIR/$(printf '%02d' "$STEP")-$1.png"
  # The app settles on the new display after a posture change or a turn.
  sleep 2
  xcrun simctl io "$UDID" screenshot --display="$2" "$png" > /dev/null
  local code=0
  node "$CHECKS" fills-screen --screenshot "$png" --sizes "$3" || code=$?
  case "$code" in
    0) echo "  ✓ $1 fills its display ($png)" ;;
    1)
      echo "  ✗ $1: letterboxed ($png)" >&2
      FAILED=1
      ;;
    *)
      echo "  ✗ $1: couldn't measure ($png)" >&2
      FAILED=1
      ;;
  esac
}

echo "=== iPhone Duo fold E2E (RUN_ID $RUN_ID, $UDID) ==="

bash "$DUO_SIM" orientation portrait "$DUO_NAME"
bash "$DUO_SIM" posture closed "$DUO_NAME"
run_phase start
check_display folded-editor "$OUTER_DISPLAY" "$OUTER_SIZES"

bash "$DUO_SIM" posture open "$DUO_NAME"
check_display unfolded-upright-editor "$INNER_DISPLAY" "$INNER_UPRIGHT_SIZE"
run_phase unfolded

bash "$DUO_SIM" orientation landscape-left "$DUO_NAME"
check_display unfolded-turned-editor "$INNER_DISPLAY" "$INNER_TURNED_SIZE"
run_phase unfolded

bash "$DUO_SIM" orientation portrait "$DUO_NAME"
bash "$DUO_SIM" posture closed "$DUO_NAME"
check_display refolded-editor "$OUTER_DISPLAY" "$OUTER_SIZES"
run_phase folded
check_display refolded-reopened "$OUTER_DISPLAY" "$OUTER_SIZES"

if [ "$FAILED" -ne 0 ]; then
  echo "=== FAILED: see the screenshots in $OUT_DIR ===" >&2
  exit 1
fi
echo "=== PASSED: screenshots in $OUT_DIR ==="
