#!/bin/bash
# Generates App Store screenshots for iPhone 6.9", iPad 13" and iPhone Duo
# into apps/mobile/fastlane/screenshots/en-US/ (the layout
# `fastlane ios upload_screenshots` uploads), signed in as the App Review demo
# account so they show exactly what reviewers will see.
#
# 1. Checks the active Xcode has the iOS 27.1+ SDK (ADR-0119), then builds a
#    Release simulator .app pointed at PROD (.env.production), unless
#    --skip-build. Needs an installed checkout (`pnpm install` at the repo
#    root): a worktree, the primary checkout or the mobile build root.
# 2. For each simulator: light appearance, 9:41 status bar, install, run
#    app-store.yaml with Maestro, check every PNG's size. The iPhone Duo runs
#    folded, so this is its outer display (prefix duo-outer).
# 3. The iPhone Duo's inner display (prefix duo-inner): Maestro can only tap
#    and capture the outer display, so for each screen app-store-duo-inner.yaml
#    opens it folded, then the script unfolds the Duo turned sideways (the
#    inner display is tall only with the device in landscape), captures the
#    inner display with simctl, and folds it again. The unfold and the turn
#    are DeviceHub's controls (e2e/duo-sim.sh): the Mac must be unlocked, the
#    Duo open in DeviceHub, and the terminal allowed Accessibility access.
#
# The outer and inner sets share one App Store Connect display type
# (APP_IPHONE_DUO), which takes at most 10 screenshots: 5 + 5.
#
# Usage: bash apps/mobile/store/screenshots/generate-ios.sh [--skip-build]
#   SCREENSHOT_NOTEBOOK  notebook to open   (default "Getting Started")
#   SCREENSHOT_NOTE      note to open       (default "Welcome to Drafto")
#   SCREENSHOT_SEARCH    search query       (default "note")
#
# Requires Xcode 27.1+, the "iPhone 17 Pro Max", "iPad Pro 13-inch (M5)" and
# "iPhone Duo" simulators (the Duo needs the iOS 27.1+ simulator runtime:
# `xcodebuild -downloadPlatform iOS`), and Maestro (~/.maestro/bin).
set -euo pipefail
trap 'echo "Error: ${BASH_SOURCE[0]}:${LINENO}: \"${BASH_COMMAND}\" failed." >&2' ERR

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MOBILE_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$MOBILE_DIR/../.." && pwd)"
OUT_DIR="$MOBILE_DIR/fastlane/screenshots/en-US"
DERIVED_DATA="$MOBILE_DIR/build/screenshots"
APP_PATH="$DERIVED_DATA/Build/Products/Release-iphonesimulator/Drafto.app"
PROD_REF="tbmjbxxseonkciqovnpl"

# "Simulator name|expected PNG size|file prefix". Native resolutions match the
# App Store Connect 6.9" iPhone, 13" iPad and iPhone Duo (outer display)
# display types exactly.
DUO_NAME="iPhone Duo"
DEVICES=(
  "iPhone 17 Pro Max|1320x2868|iphone"
  "iPad Pro 13-inch (M5)|2064x2752|ipad"
  "$DUO_NAME|1398x2034|duo-outer"
)

# One per takeScreenshot in app-store.yaml.
SHOTS_PER_DEVICE=5

# The Duo's inner display, portrait (the device held sideways), and the
# screens app-store-duo-inner.yaml opens for it, in app-store.yaml's order.
DUO_INNER_SIZE="2007x2853"
DUO_INNER_SHOTS=(notebooks notes editor search settings)
# App Store Connect's limit for one display type; outer and inner share one.
DUO_MAX_SHOTS=10

# The oldest iOS SDK a build may use (as the Fastfile's MIN_IOS_SDK): apps
# built with an older SDK don't fill the Duo's inner display (ADR-0119).
MIN_IOS_SDK="27.1"

SKIP_BUILD=false
[ "${1:-}" = "--skip-build" ] && SKIP_BUILD=true

SDK=$(xcrun --sdk iphoneos --show-sdk-version 2> /dev/null || true)
node -e 'const [a, b] = process.argv.slice(1).map((v) => v.split(".").map(Number));
  const ok = a.length > 0 && a.every(Number.isInteger) && (a[0] - b[0] || (a[1] ?? 0) - (b[1] ?? 0)) >= 0;
  process.exit(ok ? 0 : 1)' "${SDK:-x}" "$MIN_IOS_SDK" || {
  echo "Error: the active Xcode has the iOS ${SDK:-?} SDK; the screenshots need $MIN_IOS_SDK or later." >&2
  echo "Install Xcode $MIN_IOS_SDK+ and select it (sudo xcode-select -s /Applications/Xcode.app)." >&2
  exit 1
}

DUO_SIM="$MOBILE_DIR/e2e/duo-sim.sh"
CHECKS="$REPO_ROOT/scripts/lib/maestro-layout-checks.mjs"

export PATH="$HOME/.maestro/bin:$PATH"
command -v maestro > /dev/null || {
  echo "Error: Maestro is required (curl -Ls https://get.maestro.mobile.dev | bash)." >&2
  exit 1
}

# shellcheck source=../../../../scripts/lib/app-review-account.sh
source "$REPO_ROOT/scripts/lib/app-review-account.sh"
load_app_review_account
# Maestro exposes MAESTRO_* environment variables to flows, which keeps the
# password out of the command line.
export MAESTRO_APPREVIEW_EMAIL="$APPREVIEW_EMAIL"
export MAESTRO_APPREVIEW_PASSWORD="$APPREVIEW_PASSWORD"

if [ "$SKIP_BUILD" = false ]; then
  echo "→ Building a Release simulator app against prod (~20 min)"
  cd "$MOBILE_DIR"
  set -a
  # shellcheck source=/dev/null
  . ./.env.production
  set +a
  CI=1 npx expo prebuild --platform ios --clean --no-install
  (cd ios && pod install)
  # "Sign to Run Locally" (identity "-", no team or profile). It must be signed:
  # the simulator reads entitlements that Xcode embeds at link time, and an
  # unsigned build has no keychain access, so SecureStore (and with it auth)
  # fails with ERR_KEY_CHAIN and the app never leaves its loading spinner.
  xcodebuild -workspace ios/Drafto.xcworkspace -scheme Drafto -configuration Release \
    -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath "$DERIVED_DATA" build -quiet \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER=
fi

[ -d "$APP_PATH" ] || {
  echo "Error: $APP_PATH not found — run without --skip-build." >&2
  exit 1
}
# The Supabase URL is baked into the embedded Expo config; refuse to capture
# from a build that points anywhere but prod.
grep -q "$PROD_REF" "$APP_PATH/EXConstants.bundle/app.config" || {
  echo "Error: $APP_PATH is not a prod build (no $PROD_REF in its Expo config)." >&2
  exit 1
}

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/iphone-*.png "$OUT_DIR"/ipad-*.png "$OUT_DIR"/duo-*.png

# The simulator named $1's UDID, or nothing.
udid_of() {
  xcrun simctl list devices available -j |
    node -e 'const n=process.argv[1];const d=Object.values(JSON.parse(require("fs").readFileSync(0)).devices).flat().find(x=>x.name===n);process.stdout.write(d?d.udid:"")' "$1"
}

# The screen ID simctl gives the Duo display with this portrait pixel size.
duo_display_id() {
  xcrun simctl io "$1" enumerate 2> /dev/null | awk -v want="$2" '
    /Screen ID:/ { id = $3 }
    /Pixel Size:/ { gsub(/[{},]/, ""); if ($3 "x" $4 == want) { print id; exit } }'
}

for device in "${DEVICES[@]}"; do
  IFS='|' read -r name size prefix <<< "$device"
  udid=$(udid_of "$name")
  # A missing simulator (deleted, or lost when the CoreSimulator devices folder
  # moved) is created from the device type of the same name, on the newest
  # runtime that supports it.
  if [ -z "$udid" ]; then
    echo "→ creating simulator '$name'"
    udid=$(xcrun simctl create "$name" "$name") || {
      echo "Error: simulator '$name' not found, and creating it failed (install its runtime: Xcode → Settings → Components)." >&2
      exit 1
    }
  fi

  echo "→ $name ($udid)"
  # English system UI, so system sheets (e.g. "Save Password?") match the flow
  # and nothing localised leaks into the shots. Takes effect on boot.
  xcrun simctl shutdown "$udid" 2> /dev/null || true
  xcrun simctl boot "$udid"
  xcrun simctl spawn "$udid" defaults write -g AppleLanguages -array en
  xcrun simctl spawn "$udid" defaults write -g AppleLocale en_US
  xcrun simctl shutdown "$udid"
  xcrun simctl boot "$udid"
  xcrun simctl bootstatus "$udid" -b > /dev/null
  xcrun simctl ui "$udid" appearance light
  xcrun simctl status_bar "$udid" override --time "9:41" --dataNetwork wifi --wifiMode active \
    --wifiBars 3 --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
  xcrun simctl install "$udid" "$APP_PATH"
  # The Duo's outer display: folded, upright. DeviceHub doesn't switch back to
  # the Duo after the reboot above; duo-sim.sh selects it in the sidebar.
  if [ "$name" = "$DUO_NAME" ]; then
    bash "$DUO_SIM" orientation portrait
    bash "$DUO_SIM" posture closed
  fi

  maestro --device "$udid" test "$SCRIPT_DIR/app-store.yaml" \
    -e OUT="$OUT_DIR/$prefix" \
    -e NOTEBOOK="${SCREENSHOT_NOTEBOOK:-Getting Started}" \
    -e NOTE="${SCREENSHOT_NOTE:-Welcome to Drafto}" \
    -e QUERY="${SCREENSHOT_SEARCH:-note}"

  # The Duo stays booted, signed in, for its inner-display pass below.
  if [ "$name" != "$DUO_NAME" ]; then
    xcrun simctl status_bar "$udid" clear
    xcrun simctl shutdown "$udid"
  fi

  shopt -s nullglob
  pngs=("$OUT_DIR/$prefix"-*.png)
  shopt -u nullglob
  [ "${#pngs[@]}" -eq "$SHOTS_PER_DEVICE" ] || {
    echo "Error: expected $SHOTS_PER_DEVICE $prefix screenshots, got ${#pngs[@]}." >&2
    exit 1
  }
  for png in "${pngs[@]}"; do
    assert_png_size "$png" "$size"
    assert_png_opaque "$png"
  done
done

# --- iPhone Duo, inner display ---
duo_udid=$(udid_of "$DUO_NAME")
inner_display=$(duo_display_id "$duo_udid" "$DUO_INNER_SIZE")
[ -n "$inner_display" ] || {
  echo "Error: couldn't find the $DUO_NAME's inner display in 'simctl io enumerate'." >&2
  exit 1
}
echo "→ $DUO_NAME inner display ($duo_udid, screen $inner_display)"
shot=0
for screen in "${DUO_INNER_SHOTS[@]}"; do
  shot=$((shot + 1))
  png="$OUT_DIR/duo-inner-$(printf '%02d' "$shot")-$screen.png"
  # Folded and upright: Maestro opens the screen.
  bash "$DUO_SIM" orientation portrait
  bash "$DUO_SIM" posture closed
  maestro --device "$duo_udid" test "$SCRIPT_DIR/app-store-duo-inner.yaml" \
    -e SHOT="$screen" \
    -e NOTEBOOK="${SCREENSHOT_NOTEBOOK:-Getting Started}" \
    -e NOTE="${SCREENSHOT_NOTE:-Welcome to Drafto}" \
    -e QUERY="${SCREENSHOT_SEARCH:-note}"
  # Unfolded and turned: the inner display is tall.
  bash "$DUO_SIM" orientation landscape-left
  bash "$DUO_SIM" posture open
  sleep 2
  # simctl writes the display's rounded-corner mask as alpha, which App Store
  # Connect refuses: capture a JPEG and store it as an opaque PNG.
  xcrun simctl io "$duo_udid" screenshot --display="$inner_display" --type=jpeg "$png.jpg" > /dev/null
  sips -s format png "$png.jpg" --out "$png" > /dev/null
  rm -f "$png.jpg"
  assert_png_size "$png" "$DUO_INNER_SIZE"
  assert_png_opaque "$png"
  node "$CHECKS" fills-screen --screenshot "$png" --sizes "$DUO_INNER_SIZE" > /dev/null || {
    echo "Error: $png doesn't fill the inner display (letterboxed, or the display is off)." >&2
    exit 1
  }
done
bash "$DUO_SIM" orientation portrait
bash "$DUO_SIM" posture closed
xcrun simctl status_bar "$duo_udid" clear
xcrun simctl shutdown "$duo_udid"

shopt -s nullglob
duo_pngs=("$OUT_DIR"/duo-*.png)
shopt -u nullglob
[ "${#duo_pngs[@]}" -le "$DUO_MAX_SHOTS" ] || {
  echo "Error: ${#duo_pngs[@]} iPhone Duo screenshots; App Store Connect takes at most $DUO_MAX_SHOTS." >&2
  exit 1
}

echo "Done: $(ls "$OUT_DIR"/iphone-*.png "$OUT_DIR"/ipad-*.png "$OUT_DIR"/duo-*.png | wc -l | tr -d ' ') screenshots in $OUT_DIR"
