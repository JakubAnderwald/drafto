# 0119 — Mobile Wide-Window Layout and the iOS 27.1 SDK Floor for iPhone Duo

- **Status**: Accepted
- **Date**: 2026-12-12
- **Authors**: Jakub Anderwald, Claude (issue #940)

## Context

Apple's foldable iPhone Duo (2026-10-23) has two displays: an outer one of 466×678 pt (1398×2034 px at 3×) and an inner one of 669×951 pt (2007×2853 px). App Store Connect shows "Made for iPhone Duo" on a version built with the iOS 27.1 SDK or later that has iPhone Duo screenshots. An app built with an older SDK sits in a smaller window on the inner display, and from April 2027 Duo screenshots are reportedly required for new submissions.

Drafto's iOS app had no layout of its own for a wide window: on an iPad, and so on the inner display, it was the phone layout stretched, with lines too long to read in the editor. The release lanes didn't check which SDK built the app.

What we found on the Duo simulator (Xcode 27.2, iOS 27.2 runtime, 2026-12-12):

- The Duo is an iPhone: its profile lists product family 1 only, so `Platform.isPad` and `supportsTablet` never reach it.
- The posture belongs to the whole device. Held upright and unfolded (Portrait), the inner display is **wide**, 951×669 pt; it is tall, 669×951 pt, only with the device in Landscape. The app is portrait-only on iPhone (`orientation: "portrait"`), yet on the inner display it fills the whole display in both, with no letterboxing. So no orientation change is needed.
- React Native's `Dimensions` (`useWindowDimensions`) and the safe-area frame both follow a fold and an unfold under the app's UIScene lifecycle ([ADR-0046](./0046-ios-uiscene-lifecycle.md)); `Dimensions` updates a frame earlier.
- `simctl` has no fold command, and `simctl io … screenConfig power on|off` does not fold the device: SpringBoard hangs and crashes. The posture is a control in Xcode 27's DeviceHub.app (which replaced Simulator.app): toolbar buttons whose help text is "Closed", "Partially Open" and "Open".
- Both displays keep a strip for a floating status pill (time, Wi-Fi), reported as a side safe-area inset: right 84 pt on the outer display and on the wide inner one, top 82 pt on the tall inner one. The navigation header and the tab bar already respect it; the screens' own content didn't, so on the outer display the pill covered the swipe hint's dismiss button and the notebook counts, and a tap meant for the button opened Control Center.
- With the keyboard up, turning the inner display left the formatting toolbar behind the keyboard. React Native's `KeyboardAvoidingView` re-measures only on a keyboard event or a change in its own height; its own layout fires first, while the editor's `keyboardVerticalOffset` (the header's height) is still the old window's, and it ignores the corrected offset one render later.
- Maestro measures, taps and captures in the outer display's coordinates only. On the inner display its taps miss and its screenshots show the outer display. Its assertions still read the app, but in a hierarchy shifted by the outer display's origin, from which elements that land far left or above it (the editor's title field, the Bold button) are dropped.

## Decision

1. **SDK floor.** Every iOS build comes from the iOS 27.1 SDK or later. `assert_ios_sdk!` (`MIN_IOS_SDK = "27.1"`) is the first step of the Fastfile's iOS `build_and_submit` lane, which every TestFlight, App Store and release-train build goes through on any machine. It stops the lane before `expo prebuild`, naming the SDK it found and the fix. `store/screenshots/generate-ios.sh` runs the same check.
2. **Wide-window layout, keyed on width.** A window at least `layout.wideBreakpoint` (600 pt) wide gets the wide layout: above every phone's portrait width and the Duo's outer display, below its inner display and every iPad. Lists (notebooks, notes, search, trash), settings and the editor's title and body sit in a centred column capped at `layout.readableMaxWidth` (720 pt); auth forms at `layout.formMaxWidth` (400 pt). Headers, the tab bar, the formatting toolbar and full-width bars keep their full-width backgrounds, with their content in the same column. Below the breakpoint nothing changes, except on a window with side safe-area insets (the Duo's status-pill strip), where the same style moves the content out of them: margins on a narrow window, and on a wide one a cap shrunk, when needed, so the centred column clears the larger inset. The FAB, the toasts and the editor's WebView (`sideInsetStyle`) clear them too. The tokens live in `apps/mobile/src/theme/layout.ts` (mobile-only); `useLayoutWidth` / `useReadableLayout` / `ReadableColumn` apply them, and `EDITOR_COLUMN_CSS` caps the editor's `.ProseMirror` to the same column.
3. **A resize changes styles, never the tree.** The width reaches the screens only as style values, so a fold or an unfold re-flows a screen in place: no screen, title field or editor WebView remounts, and scroll position and unsaved text survive. The width comes from the safe-area frame (`useSafeAreaFrame`), the root view's native layout. A lint rule bans `Dimensions.get()` in app code, because it is read once and never follows a resize. The editor's `OffsetAwareKeyboardAvoidingView` re-measures when its offset changes, so a resize with the keyboard up keeps the toolbar on the keyboard; it calls the internal React Native's view uses for its own re-measure, and a unit test fails if an upgrade renames it.
4. **The inner display gets this column layout, not two panes.** A two-pane notebook / note layout would switch between a stack and a split view on every fold, remounting the editor WebView mid-edit.
5. **Testing on the Duo.** `apps/mobile/e2e/duo-sim.sh` folds, unfolds and turns the simulator through DeviceHub's controls (System Events, Accessibility). `run-duo-e2e.sh` runs `ios-only/11-duo-fold.yaml` in phases around the folds: every tap and keystroke happens folded, the keyboard stays up through the unfold and the turn, and the unfolded phase only asserts what Maestro can still read there (the editor and its text). After each step it screenshots the display in use with `simctl io --display` and runs the `fills-screen` pixel check (`scripts/lib/maestro-layout-checks.mjs`), which fails on black bars at any edge. The flow is runner-only in the factory's device plan.
6. **Store screenshots.** `generate-ios.sh` adds 5 outer-display screenshots (`app-store.yaml`, folded) and 5 inner-display ones: for each screen `app-store-duo-inner.yaml` opens it folded, then the script unfolds the Duo turned sideways and captures the inner display with simctl, stored as an opaque PNG. Both sets go to App Store Connect's single `APP_IPHONE_DUO` display type, which takes 10 at most; fastlane 2.242.0 maps all four Duo sizes to it, so `upload_screenshots` needs no change.

## Consequences

- **Positive**: The app fills both Duo displays, and long lines no longer stretch across an iPad. Folding mid-edit keeps the screen and the text. A build from an old Xcode fails in seconds with a clear message instead of shipping a letterboxed app. The Duo label needs only the next App Store version plus its screenshots.
- **Negative**: The Duo tests and the screenshot generator need an unlocked Mac with DeviceHub showing the Duo, and Accessibility access for the terminal; an unattended lane can't run them. They drive a GUI that a later Xcode may change, and Maestro can't type on the inner display, so editing there stays a manual In Test step. Android tablets wider than 600 dp get the column too, untested on a device.
- **Neutral**: Every machine that builds iOS needs Xcode 27.1+ (the Mac mini and the MacBook have 27.2), and every machine that runs the Duo tests needs the iOS 27.1+ simulator runtime (`xcodebuild -downloadPlatform iOS`).

## Alternatives Considered

- **Key the layout on `Platform.isPad`.** The Duo is an iPhone, so its inner display would keep the stretched phone layout.
- **A two-pane notebook / note layout on the inner display.** Rejected for the remount on every fold (Decision 4); neither full-screen use nor the label needs it.
- **Allow landscape (`orientation: "default"`) and lock portrait on narrow windows.** Not needed: the portrait-only app already fills the inner display in both orientations.
- **Fold with `simctl io screenConfig power`.** It crashes SpringBoard instead of changing the posture.
- **Capture the inner display with Maestro.** Its screenshots show the outer display, and its taps miss on the inner one.
