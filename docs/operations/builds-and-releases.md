# Builds and Releases

Operational runbook for building and releasing Drafto's web, iOS, Android, and macOS apps. This is the single source of truth for build commands, environment variables, and release procedures.

All builds run locally via Fastlane. CI workflows exist but are non-functional (see [CI workflows](#ci-workflows) below).

## Release command reference

| Platform          | Beta (TestFlight / Internal)                  | Promote a tested beta (`promote`)                                    | Rebuild + upload (hotfix)                     |
| ----------------- | --------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------- |
| **Android**       | `cd apps/mobile && pnpm release:beta:android` | `cd apps/mobile && pnpm release:promote:android version_code:<code>` | `cd apps/mobile && pnpm release:prod:android` |
| **iOS**           | `cd apps/mobile && pnpm release:beta:ios`     | `cd apps/mobile && pnpm release:promote:ios`                         | `cd apps/mobile && pnpm release:prod:ios`     |
| **macOS**         | `cd apps/desktop && pnpm release:beta`        | `cd apps/desktop && pnpm release:promote`                            | `cd apps/desktop && pnpm release:production`  |
| **Android + iOS** | `cd apps/mobile && pnpm release:beta:all`     | —                                                                    | `cd apps/mobile && pnpm release:prod:all`     |

Beta lanes are pre-authorized. Everything in the other two columns reaches the
public stores and needs explicit user approval per
[CLAUDE.md → Release Authorization](../../CLAUDE.md#release-authorization). The dark
factory's beta dispatch refuses all of them (`assertBetaOnly` in
`scripts/lib/dispatch-release.mjs`; its `release:promote` pattern covers
`release:promote:android` too).

On iOS and macOS, `promote` submits a TestFlight build for App Store review. On
Android, it puts a bundle Play already holds (an internal-track beta) on the
production track as a staged rollout. Play has no separate submission lane, but it
can still review the update: committing the edit sends the change for review as part
of Play's publishing flow, and the Play Console shows it as _In review_ until Google
is done. So a successful Android `promote` (or `set_rollout`) means Play accepted the
release on the track, not that users have it yet. With managed publishing turned on
in the Play Console, an approved change also waits there until someone publishes it.
See [Play commits the whole app](#play-commits-the-whole-app-not-one-edit).

Once a version is promoted, these lanes follow it up. None of them builds or uploads
anything:

| Platform    | Status (read-only)                                          | Rollout control                                                                                                                                                                                           |
| ----------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Android** | `cd apps/mobile && pnpm release:status:android`             | `pnpm release:rollout:android version_code:<code> rollout:<fraction>` · `pnpm release:halt:android version_code:<code>` ([staged rollout](#staged-rollout-on-google-play-production-rollout-halt-status)) |
| **iOS**     | `cd apps/mobile && pnpm release:status:ios version:<x.y.z>` | `pnpm release:phased:ios action:<pause\|resume\|complete> version:<x.y.z>` ([phased release](#app-store-status-and-phased-release-ios))                                                                   |
| **macOS**   | `cd apps/desktop && pnpm release:status version:<x.y.z>`    | `pnpm release:phased action:<pause\|resume\|complete> version:<x.y.z>` ([phased release](#mac-app-store-status-and-phased-release))                                                                       |

The status lanes only read the store, so they are safe to run any time. The
rollout-control lanes change what public-store users get (on iOS and macOS, only
through automatic updates), so they need the same
explicit approval as `promote`. The factory's beta dispatch never runs them: it only
builds `release:beta:all` and `release:beta`.

### Release tag guard (`require_tag`)

A release tag marks a build made from merged `main`:

- `mobile@<version>+ios.<build>`
- `mobile@<version>+android.<versionCode>`
- `desktop@<version>+<build>`

The beta lanes push these tags. A pre-merge test build (`DRAFTO_INTEST_ISSUE` set)
is never tagged. So a tag is the proof that a build number is a release candidate and
not a test build of an unmerged PR. Without a pinned build, iOS and macOS `promote`
pick the newest build of the version, and Play's internal track serves the newest
upload, which is often a pre-merge build.

`require_tag:true` makes `promote` refuse a build without its tag. The check runs
before the lane calls App Store Connect or Google Play, so a refused run changes
nothing.

| Lane                           | Default             | With the guard on                                                                                                                                                       |
| ------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `android promote`              | `require_tag:true`  | Needs the exact tag `mobile@<any version>+android.<version_code>`. Neither a `mobile-alpha@…` closed-testing tag nor a longer code that ends in the same digits counts. |
| `ios promote`                  | `require_tag:false` | `build_number:` (digits) is required, and the tag `mobile@<apps/mobile/package.json version>+ios.<build_number>` must exist.                                            |
| `mac promote` (`apps/desktop`) | `require_tag:false` | `build_number:` (digits) is required, and the tag `desktop@<apps/desktop/package.json version>+<build_number>` must exist.                                              |

Where the lanes look for the tag:

- **Mobile (Android and iOS):** `git fetch --tags origin` first, then the local tags,
  then `git ls-remote --tags origin` if no local tag matches. A failed fetch only logs
  a warning. The lane still checks the local tags, so an exact tag already present
  locally is accepted. If listing the local tags fails, the lane goes on to query
  origin. The lane refuses if `ls-remote` fails and no local tag matched.
- **macOS:** the local tags, then `git ls-remote --tags origin`. It does not fetch. If
  `ls-remote` fails, the lane refuses, because it cannot verify the tag.

The beta lanes treat a failed tag or tag push as non-fatal ("Release tagging failed
(non-fatal)" in the lane log), so a beta of `main` can reach the store without its
tag. To ship such a build, push the tag by hand on the commit it was built from, for
example `git tag mobile@1.8.0+ios.92 <sha> && git push origin mobile@1.8.0+ios.92`,
or pass `require_tag:false`.

### Lane results for scripts (`DRAFTO_RESULT`)

The `promote`, rollout, halt, status and phased-release lanes print one
machine-readable line once their work has succeeded: `DRAFTO_RESULT ` followed by a
JSON object on the same line. A script that runs a lane reads the **last** stdout
line starting with `DRAFTO_RESULT `. fastlane's summary table still prints after it.
The lanes write the line straight to stdout, so it carries no fastlane timestamp. A
lane that fails or refuses prints no such line, so a missing line means the lane did
not confirm success. The one exception is a `promote` that refuses its
[store texts](#store-texts-in-the-promote-lanes): it prints `textsRefused` and fails. It does not prove the store is unchanged. A refusal (the tag
guard, or a Play refusal inside its edit) writes nothing, but a lane can fail after a
write went through. The Apple `promote` lanes set the phased-release and
automatic-release settings before `deliver` submits, and a Play commit can land even
when its response is lost. Before you run a lane that changes the store again, read
the store's state with the status lane (`release:status:android`,
`release:status:ios`, `release:status`). The release train does this: when a
promote prints no result, its next step is a status read, not a second promote.

| Lane                          | Keys                                                                                                                                                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ios promote`, `mac promote`  | `platform` (`"ios"` / `"macos"`), `version`, `build` (a string), `submitted` (`true` when App Store Connect shows the review submission, `"unverified"` when the lookup failed, `false` for `submit:false`), `phasedRelease`, `automaticRelease`                                                   |
| `android promote`             | `platform: "android"`, `versionCode`, `rollout`, `status` (`"inProgress"` / `"completed"`), `dryRun`, `superseded` (the version codes of an unfinished rollout it replaced). On a code already on production: its current `rollout` and `status` (e.g. `"halted"`) and `alreadyOnProduction: true` |
| `android set_rollout`         | `platform`, `versionCode`, `rollout`, `status`, `dryRun`, `changed`                                                                                                                                                                                                                                |
| `android halt`                | `platform`, `versionCode`, `rollout` (`null` for a halted completed release), `status: "halted"`, `dryRun`, `changed`                                                                                                                                                                              |
| `android release_status`      | `platform`, `track: "production"`, `releases`: one `{versionCodes, status, userFraction, name}` per production release                                                                                                                                                                             |
| `ios release_status`, `mac …` | `platform`, `version`, `appStoreState`, `appVersionState`, `build`, `phasedRelease` (`{state, currentDayNumber}` or `null`), `releaseType` (`AFTER_APPROVAL` / `MANUAL` / `SCHEDULED`). Every value but `platform` and `version` is `null` when App Store Connect has no such version              |
| `ios phased_release`          | the `release_status` keys, with `phasedRelease` as it is after the call, plus `action`, `previousState`, `changed`                                                                                                                                                                                 |
| `mac phased_release`          | `platform`, `version`, `action`, `previousState`, `changed`, `phasedRelease` (`{state, currentDayNumber}` after the call)                                                                                                                                                                          |

For example, `pnpm release:promote:android version_code:95` ends with:

```text
DRAFTO_RESULT {"platform":"android","versionCode":95,"rollout":0.2,"status":"inProgress","dryRun":false,"superseded":[]}
```

Android also has a **closed testing (alpha)** lane, `cd apps/mobile && pnpm release:alpha:android`.
It is not a beta lane in the sense above: run it only when the user asks for it, and
the factory refuses it too. See
[Release to Google Play closed testing (alpha)](#release-to-google-play-closed-testing-alpha).

**`promote` vs. the hotfix column.** `promote` ships the binary beta testers
already tested. It resolves an existing App Store Connect build, or on Android a
bundle Play already holds, and never compiles anything. The `release:prod:*` /
`release:production` lanes rebuild from source and
upload a brand-new binary nobody has run. Prefer `promote` unless you specifically
need a fresh build, and see [ADR-0040](../adr/0040-app-store-promote-lanes.md).

## Build environment mapping

### Mobile

| Build Type  | Env File          | Backend     | Supabase Ref           | Command                             |
| ----------- | ----------------- | ----------- | ---------------------- | ----------------------------------- |
| **Debug**   | `.env`            | Development | `huhzactreblzcogqkbsd` | `pnpm android` / `expo run:android` |
| **Release** | `.env.production` | Production  | `tbmjbxxseonkciqovnpl` | `pnpm android:release-local`        |

When asked to build a mobile APK, always confirm which environment (dev or production) the user wants. Release APK output path: `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`.

### Desktop

Desktop uses the same env-file convention: `apps/desktop/.env` for development, `apps/desktop/.env.production` for production.

## Local build prerequisites

- **Ruby**: rbenv with Ruby 3.3.7 (global default), Bundler 4.0.9
- **Fastlane**: Installed via Bundler (`bundle exec fastlane`)
- **Signing secrets**: Loaded automatically by both Fastfiles from `~/drafto-secrets/android-env.sh` (Android keystore, ASC API key) and `~/drafto-secrets/match-env.sh` (`MATCH_PASSWORD`). `load_local_secrets` parses bare `KEY=value` lines as well as `export KEY=value`, so neither file needs an `export` and no `set -a` wrapper is required.
- **Locale**: `LANG=en_US.UTF-8` required for CocoaPods (set in Fastfiles and nightly script)
- **Worktree note**: Git worktrees do not share Ruby gems. Run `bundle install` in the worktree's `apps/mobile/` (or `apps/desktop/`) directory before using Fastlane commands. Also copy `google-play-service-account.json` into the worktree if needed for store submissions.

### Required environment variables

Android builds:

```bash
export ANDROID_KEYSTORE_PATH="$HOME/drafto-secrets/drafto-release.keystore"
export ANDROID_KEYSTORE_PASSWORD="<password>"
export ANDROID_KEY_PASSWORD="<password>"
export ANDROID_KEY_ALIAS="54e4e5b83ca8617c2a3d8dbc2a5dbd87"
```

iOS and macOS builds:

```bash
export ASC_API_KEY_ID="<key-id>"
export ASC_API_ISSUER_ID="<issuer-id>"
export ASC_API_KEY_P8_PATH="/path/to/AuthKey.p8"
```

These are sourced automatically from `~/drafto-secrets/android-env.sh` on local machines set up per [local dev setup](./local-dev-setup.md).

## Known release gotchas

Recurring issues hit when running release lanes locally. Check these first if a release fails on a fresh machine or worktree.

### "3rd Party Mac Developer Installer" cert missing

`fastlane mac beta` signs the `.pkg` with `productbuild --sign "3rd Party Mac Developer Installer: …"`. This cert is **not** managed by Match (the Matchfile uses `type("appstore")`, which only fetches the "Apple Distribution" code-signing cert). It must be installed manually per machine via Xcode → Settings → Accounts → Manage Certificates… → `+` → "Mac Installer Distribution".

Verify before running the lane:

```bash
security find-identity -v -p basic | grep "3rd Party Mac Developer Installer"
```

If missing, `productbuild` fails with `Could not find appropriate signing identity`. One-time per machine; worktrees inherit the host's keychain.

### Xcode 27: iOS build fails on pod deployment targets / `UIAction.subtitle`

Xcode 27 (installed on the Mac mini on 2026-10-04) breaks every iOS build in two ways:

- It rejects deployment targets below iOS 15.0 as an error, and several pods (SDWebImage, GoogleSignIn, AppAuth, GTMSessionFetcher, RNSVG…) still declare 9.0–12.4. The `with-ios-pod-deployment-target` config plugin raises every pod target below 15.1 to 15.1 on each `expo prebuild`. It never lowers one. Don't override `IPHONEOS_DEPLOYMENT_TARGET` on the `xcodebuild` command line instead: that also _lowers_ pods that need iOS 16, and they then fail to compile.
- Its SDK marks `UIAction.subtitle` iOS 16+, which expo-router 55.0.18 uses unguarded with a 15.1 target. `patches/expo-router@55.0.18.patch` wraps it in `#available(iOS 16.0, *)`. `apps/mobile/package.json` pins `expo-router` to exactly `55.0.18` so the patch keeps applying. A bump (including a Dependabot patch bump) must re-create the patch with `pnpm patch` or drop it if upstream fixed the guard. Otherwise `pnpm install` fails on the unused patch.
- It builds against the iOS 27 SDK, and iOS 27 stops an app built with that SDK that has not adopted the UIScene lifecycle: UIKit traps in `_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption` and the app crashes on every launch on an iOS 27 device. Expo's AppDelegate template (SDK 55, and still SDK 57) uses the legacy window lifecycle, so the `with-ios-scene-lifecycle` config plugin adds a scene manifest and a `SceneDelegate` on each `expo prebuild` ([ADR-0046](../adr/0046-ios-uiscene-lifecycle.md)). The plugin fails prebuild if Expo's template changes. **Every iOS build made between 2026-10-04 and mobile 1.4.3 crashes on launch on iOS 27**, including TestFlight 1.4.1 (44) and 1.4.2 (45). An iOS 26 simulator does not reproduce it; test on an iOS 27 simulator or device.

### iOS SDK floor: Xcode 27.1 or later (iPhone Duo)

Every iOS build must come from the **iOS 27.1 SDK or later** ([ADR-0119](../adr/0119-mobile-wide-window-layout-and-ios-sdk-floor.md)). An app built with an older SDK sits in a smaller window on the iPhone Duo's inner display, and App Store Connect gives the "Made for iPhone Duo" label only to a version built with 27.1+. The first step of the iOS `build_and_submit` lane, `assert_ios_sdk!` (`MIN_IOS_SDK` in `apps/mobile/fastlane/Fastfile`), reads `xcrun --sdk iphoneos --show-sdk-version` and stops every iOS beta, production and release-train build before `expo prebuild` when it is older:

```text
This Xcode has the iOS 27.0 SDK; iOS builds need 27.1 or later (iPhone Duo full-screen and the "Made for iPhone Duo" label). Install Xcode 27.1 or later and select it (sudo xcode-select -s /Applications/Xcode.app), then re-run.
```

The Mac mini and the MacBook have Xcode 27.2 (iOS 27.2 SDK). `store/screenshots/generate-ios.sh` runs the same check.

### Missing `.env` / `.env.production` files

`pnpm release:beta:*` and `pnpm release:prod:*` need `apps/mobile/.env` (dev) and `apps/mobile/.env.production` (prod); desktop equivalents at `apps/desktop/.env{,.production}`. Without them, `expo prebuild` fails with `google-signin without Firebase config plugin: Missing iosUrlScheme in provided options`.

These files hold Expo public env vars (Supabase URL/anon key, Google iOS URL scheme) and are gitignored. They are **not** in `~/drafto-secrets/` — restore from a personal backup. Worktree copy steps for these files are in [`CLAUDE.md`](../../CLAUDE.md) → "Worktree Workflow".

### TestFlight upload (macOS and iOS): `CDUploaderStateInfoResumeFilePath` after "UPLOAD SUCCEEDED"

altool sometimes uploads the build (the macOS `.pkg` or the iOS `.ipa`), reports that the upload succeeded, and then logs `ERROR: … Failed to create URL for 'CDUploaderStateInfoResumeFilePath'. The file doesn't exist.` fastlane fails the upload on that line. The lane then stops before the release notes, the released-issue comments and the release tag, although the build is in App Store Connect. Desktop 0.4.4 builds 74 and 76 and iOS 1.4.7 build 66 hit it.

`mac beta` and `ios beta` treat that one error as spurious only if App Store Connect lists the build they just uploaded, under the same build number, platform and version, in the `PROCESSING` or `VALID` state. They poll for up to 10 minutes, log `altool's error was spurious — continuing`, and finish the lane (`upload_to_testflight_checked` in each app's `fastlane/Fastfile`). Anything else still fails the lane:

- any other upload error, including another altool diagnostic or a non-zero altool exit reported alongside this one
- this error when the build never shows up. The failure message includes the last App Store Connect lookup error, if any.
- this error when Apple has marked the build `INVALID` or `FAILED`

The production rebuild lanes (`pnpm release:prod:ios`, `pnpm release:production`) are **not** covered, because they submit for review in the same call. If one stops on this error, check App Store Connect: if the build is there, submit it with the promote lane (`pnpm release:promote:ios` / `pnpm release:promote`) instead of rebuilding.

### macOS `with-environment.sh: No such file` (`REACT_NATIVE_PATH`)

The Hermes and bundling script phases source `$REACT_NATIVE_PATH/scripts/xcode/with-environment.sh`. The Podfile used to call `react_native_post_install(installer)` with no path, so `REACT_NATIVE_PATH` defaulted to `${PODS_ROOT}/../../node_modules/react-native`, that is `apps/desktop/node_modules/react-native`. A clean install never creates that directory, so a build from a fresh checkout failed there (#558). The Podfile now passes the hoisted fork: `react_native_post_install(installer, '../../../node_modules/react-native-macos')`. `pod install` writes the result into the Pods project and `Drafto.xcodeproj` as `${PODS_ROOT}/../../../../node_modules/react-native-macos`. Don't hand-edit those values, and don't create the missing directory by hand.

### macOS dependency preflight / `NODE_BINARY`

Before CocoaPods, `build_and_submit` checks the checkout's dependencies. It refuses to build unless the installed `node_modules/react-native-macos` is exactly the version `apps/desktop/package.json` declares, and `node_modules/react` is 19.2.x. A stale checkout (the retired fossil, or a `git pull` with no install after it) compiles green and then crashes in Hermes at launch. The fix is `pnpm install` at the repo root. `scripts/lib/dispatch-release.mjs` (`assertDesktopDeps`) runs the same check before the factory spawns a desktop lane.

The lane also clears a stale Pods cache. A gitignored `apps/desktop/macos/Pods` that doesn't match the committed `Podfile.lock` can make CocoaPods refuse to install ("could not find compatible versions for pod `hermes-engine`", seen in a checkout whose `Pods` dated from react-native-macos 0.81). When `Pods/Manifest.lock` is missing or differs from `Podfile.lock`, `clear_stale_pods_cache!` deletes `macos/Pods` and `macos/build`, so the build runs a full `pod install` and a cold Xcode build. The factory's build roots apply the same rule (`_beta_root_drop_stale_pods` in `scripts/lib/beta-build-root.sh`).

The lane also keeps `apps/desktop/macos/.xcode.env.local` valid. Xcode's script phases read `NODE_BINARY` from it. `pod install` writes it only when it is missing, so a path to a removed or upgraded node would survive. The lane rewrites it from `node -p process.execPath` when it is missing or its `NODE_BINARY` is not executable. Don't copy it from another checkout.

### `react-native-macos` patch key `~0.83.0`

`patches/react-native-macos@0.83.0.patch` makes `-[RCTView handleKeyboardEvent:]` in `React/Views/RCTView.m` return `NO` when `self.reactTag` is nil. Without it, a key the editor doesn't handle (Escape, an unbound shortcut) crashes the app (desktop 0.4.4 build 70, [ADR-0063](../adr/0063-desktop-native-runtime-patches.md), [ADR-0067](../adr/0067-desktop-moves-to-react-native-macos-0-83.md)). The root `package.json` registers it under the range key `react-native-macos@~0.83.0`, and `apps/desktop/package.json` pins `react-native-macos` exactly. A patch bump (0.83.x) reapplies the patch, or `pnpm install` fails loudly if the hunk no longer applies. A minor bump (0.84) must re-create the patch with `pnpm patch` and widen the key by hand, or drop it if upstream now guards a nil `reactTag`. Otherwise `pnpm install` rejects the unused patch when it re-resolves, and `scripts/__tests__/desktop-native-build-config.test.mjs` fails in CI because the key no longer covers the pin. Dependabot opens rnm bumps in its `react-native` group, together with `react-native` and desktop's `@react-native/*` tooling, never in the weekly `minor-and-patch` group (`.github/dependabot.yml`). It ignores `react-native` and `@react-native/*` minors, so an rnm minor's PR carries rnm alone: raise `react-native` in both apps and desktop's tooling to its `react-native` peer by hand in that PR. Mobile's `react-native` minor is tied to the Expo SDK, so that PR waits for an Expo SDK that supports the new `react-native`. Every `react-native-macos` bump, including a Dependabot one, needs a TestFlight build that opens a note before merge: CI doesn't build macOS.

### macOS has no `tentap` pod

`@10play/tentap-editor` 1.1.0 ships a `tentap` pod for its `TenTapKeyboard` module, but the podspec is iOS-only. Autolinking skips a pod whose podspec doesn't support the target's platform, so the macOS app gets no `tentap` pod. `TurboModuleRegistry.get('TenTapKeyboard')` returns `null` there, and tentap falls back to its JS keyboard driver. That is expected. If a `tentap` pod shows up in `apps/desktop/macos/Podfile.lock`, or `pod install` rejects it, the platform filter in `react-native-macos`'s autolinking has changed.

### macOS `pod install` fails in codegen: `setToolbarMenuElementOptions must be of type React.ElementRef<>`

`pod install` runs `react-native-macos`'s codegen (`@react-native/codegen` 0.83) over every native module's specs, for every platform, and one spec it can't parse aborts the whole install. `react-native-screens` 4.26's Android-only `StackHeaderConfigAndroidNativeComponent` is such a spec, so desktop pins screens to `~4.24.0`, the version the old fossil shipped. Before raising a desktop native module, check that `pod install` still gets through codegen. Dependabot already ignores screens minors.

### macOS archive fails in `RNSVGUIKit.macos.mm`: `use of undeclared identifier 'RCTAssert'`

`react-native-svg` 15.15.x's macOS-only `apple/RNSVGUIKit.macos.mm` calls `RCTAssert` without importing `<React/RCTAssert.h>`. `react-native-macos` 0.83's headers don't pull it in indirectly, so `build_mac_app` fails to archive. 15.16.0 added the import, and desktop pins `react-native-svg` to `15.16.1`. Don't align it with mobile's `15.15.5`: mobile stays on the 15.15 line Expo SDK 55 bundles (Dependabot ignores svg minors), pnpm nests its copy under `apps/mobile/node_modules`, and iOS doesn't compile the macOS file. CI's Desktop Checks never archive the app, so only a local `pnpm release:beta` catches this class of break.

### `Podfile.lock` must match a clean `pod install`

Commit the `apps/desktop/macos/Podfile.lock` that `pod install` writes after a `pnpm install`, in the same commit as the change that caused it. Its `PODFILE CHECKSUM` is the SHA-1 of `apps/desktop/macos/Podfile`, so any Podfile edit needs a fresh lock too. `scripts/__tests__/desktop-native-build-config.test.mjs` fails when the checksum doesn't match the Podfile. It doesn't compare pod versions, because a Dependabot bump of a desktop native module changes `package.json` but not the lock (see the `Podfile.lock` note under the macOS TestFlight release below).

### Android build hangs with `OutOfMemoryError: Metaspace`

`expo prebuild --clean` regenerates `android/gradle.properties` with Expo's template `org.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m`, and 512 MiB of Metaspace is too little for `bundleRelease`. The symptom is Gradle's _"The Daemon will expire after the build after running out of JVM Metaspace"_, then a failed task (e.g. `:app:compileReleaseArtProfile FAILED`) followed by repeated `Exception in thread "RMI TCP Connection(idle)" java.lang.OutOfMemoryError: Metaspace`. The build does not exit; it goes silent until something kills it. `release:beta:all` runs Android first, so iOS never starts either.

`apps/mobile/plugins/with-android-gradle-memory.js` sets the daemon to `-Xmx2048m -XX:MaxMetaspaceSize=1024m -XX:+ExitOnOutOfMemoryError` on every prebuild. That doubles the Metaspace headroom (the last successful build was already warning at 512 MiB). If a build still runs out, the daemon now exits at once (Gradle reports _"Gradle build daemon disappeared unexpectedly"_) instead of hanging. Raise the limit in that plugin, never in the generated file, which the next prebuild overwrites.

A build that hung before this fix does not clean up after itself. The lane (`pnpm release:beta:*` → `fastlane` → the `gradlew` client) waits forever on the wedged daemon. The daemon runs in its own process group, so killing the lane does not kill it, and a busy daemon never reaches its idle timeout. While the lane is alive the factory refuses to reuse the build root (_"mobile beta build root … is in use by pid …; refusing to reset it"_), so no later mobile beta can build. Find both and stop them:

```bash
ps -axo pid,lstart,etime,command | grep -E '[G]radleDaemon|[r]elease:beta|[f]astlane'   # a days-old ELAPSED is the hung build
kill <pid> …                                                                             # kill -9 if one ignores SIGTERM
```

## Android

App package: `eu.drafto.mobile`

### Local debug build

```bash
cd apps/mobile && pnpm android
```

Uses `.env` (development backend).

### Release APK (production backend, no submission)

```bash
cd apps/mobile && pnpm android:release-local
```

Output: `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`

### Release to Google Play internal track

```bash
cd apps/mobile && pnpm release:beta:android
```

What it does: `expo prebuild` → Gradle `bundleRelease` (signed AAB) → `upload_to_play_store` (internal track) → post release notes.

### Release to Google Play closed testing (alpha)

```bash
cd apps/mobile && pnpm release:alpha:android   # = bundle exec fastlane android alpha
```

What it does: the same build as the internal track (`expo prebuild` → Gradle
`bundleRelease` → `upload_to_play_store`), uploaded to Play's `alpha` track, which the
Play Console calls **Closed testing**. Then:

- **Release notes** go to the `alpha` track (`post-release-notes.mjs --track alpha`).
  They cover the commits since the last closed-testing release (the newest
  `mobile-alpha@*` tag), or, before there is one, since the newest `mobile@*` release.
- **No "Now live" notice** on support issues. Closed-testing testers are a hand-picked
  list, and the people who reported an issue are generally not on it. An issue is
  announced only once per platform, so an alpha notice would also stop the
  internal-track or production one they can install. `PlayRelease.announces_release?`
  in `apps/mobile/fastlane/play_release.rb` decides this.
- **The In Test build comment** is still posted when `DRAFTO_INTEST_ISSUE` is set.
- **The build is tagged** `mobile-alpha@<version>+android.<code>`, not `mobile@…`.
  The notes generator starts its range at the newest `mobile@*` tag, and
  internal-track and TestFlight testers never got a commit that shipped only to
  closed testing. With a `mobile@` tag, the next internal or TestFlight build would
  leave everything up to that commit out of its notes. The "Now live" walk
  (`comment-released-issues.mjs`) starts at the newest `mobile@*+<platform>.*` tag
  instead, so a `mobile@…+android.N` alpha tag would shift only the Android walk,
  and the iOS one only when iOS has no tag off `HEAD`. `PlayRelease.tag_prefix`
  picks the prefix.
- The notes generator skips every tag on `HEAD`, so an alpha build of a commit that
  iOS and the internal track already tagged still gets notes from the release before it.

Closed testing held build 82 (1.5.0) before this lane existed, and that build is
tagged `mobile@1.5.0+android.82`. To start the first alpha's notes there rather than
at the newest internal build, add the alpha tag on the same commit before the first
run: `git tag mobile-alpha@1.5.0+android.82 mobile@1.5.0+android.82 && git push origin mobile-alpha@1.5.0+android.82`.

**Version code across tracks.** Play needs a version code that no track has used and
that is higher than all of them. Every Android lane therefore takes the highest code
on any of `internal`, `alpha`, `beta` and `production`, plus one (`next_play_version_code`
in the Fastfile). Taking only the target track's highest code breaks once tracks
diverge: internal was at 87 while alpha held 82, so an alpha build would have reused
code 83. fastlane 2.242.0 reads an empty, missing or release-less track (our
open-testing `beta`) as no codes; 2.232.2 raised on a release-less one. Any other
failure to read a track (network, a 5xx, auth) stops the lane, because guessing that
track is empty could reuse one of its codes. The codes are read after `expo prebuild`
and right before Gradle, so a failure costs the prebuild rather than a whole build.
Nothing serialises Android lanes across machines (a factory beta on the Mac mini and
a manual lane on a laptop), and the code is baked into the AAB, so reading it late
keeps the window short: if another lane uploads the same code first, this lane's
upload fails with Play's "version code already used" error, and running it again
takes the next code.

**Google review.** Unlike the internal track, a closed-testing release goes through
Google's review before testers get it. That usually takes a few hours and can take
days. The Play Console shows its status under **Publishing overview**.

**Authorization.** This lane is **not** one of the pre-authorized beta lanes in
[CLAUDE.md → Release Authorization](../../CLAUDE.md#release-authorization). Run it when
the user asks for it. The factory never runs it: `assertBetaOnly` in
`scripts/lib/dispatch-release.mjs` refuses `release:alpha` and `fastlane … alpha`.

### Promote a tested internal-track build to production (`promote`)

```bash
cd apps/mobile && pnpm release:promote:android version_code:95                 # 20% staged rollout
cd apps/mobile && pnpm release:promote:android version_code:95 dry_run:true    # Play validates, nothing is committed
cd apps/mobile && pnpm release:promote:android version_code:95 rollout:1       # everyone at once
```

Puts a bundle Play **already holds** on the production track. It builds nothing,
uploads nothing, and runs no `expo prebuild` or Gradle. Use it for the internal-track
beta testers already ran: the version code is in the lane log and on the internal
track's release in the Play Console.

Options:

- `version_code:` is required: a positive whole number.
- `rollout:` defaults to `0.2`. It is a fraction in (0, 1]: `0.2` is 20% of users and
  `1` is everyone. Below 1 the release is `inProgress` (a staged rollout). At 1 it is
  `completed`. A percentage such as `20` is refused, so a typo can't roll a release
  out to everyone. The range is checked on the exact decimal, so a value just below 1
  that a float would round up to 1.0 (`0.99999999999999999`) is refused too, rather
  than becoming a release to everyone. `1` and `1.000` mean completed.
- `require_tag:` defaults to `true`. The lane refuses a version code without its
  `mobile@<version>+android.<code>` tag (see [the tag guard](#release-tag-guard-require_tag)).
- `dry_run:` defaults to `false`. With `true` the lane runs every check and Play
  validates the change, but the lane deletes the edit instead of committing it. Run a
  dry run before the first real promote.

The lane refuses, and leaves the track as it was, when:

- Play holds no uploaded bundle with that version code;
- production already serves a newer version code (Play users can't downgrade, so the
  candidate is stale);
- more than one production release holds the code (fix the track in the Play
  Console);
- the code is in a production draft that also holds other version codes. Play would
  serve all of them, and only the requested code passed the tag guard, so an
  untagged pre-merge build could reach production. Remove the other codes from the
  draft in the Play Console, or discard the draft, then promote again.

Promoting a code that is already on production changes nothing. The lane reports the
release's current status, which can be `halted`, so a retried run is safe. A code
that is the only one in a production draft is promoted, keeping the draft's name and
notes. If production has an unfinished rollout (`inProgress` or `halted`) of an older
code, the promote replaces it and lists that code in `superseded`.

The lane pushes no tag and posts no "Now live" comment. Run by hand, it writes no
release notes either: write the production "What's new" on the release in the Play
Console, as for [the rebuild lane](#release-to-google-play-production-track). The
release train passes `texts:` and the lane saves the
[approved store texts](#store-texts-in-the-promote-lanes) in the same edit.

#### Play commits the whole app, not one edit

Committing an edit sends for review **every** change that is ready to send for
review, including changes made by hand in the Play Console (Play's
[concurrency considerations](https://developers.google.com/android-publisher/concurrency-considerations)).
No API call commits one edit alone or lists the Console changes waiting to be sent,
so the lanes cannot check for this. Run `promote`, `set_rollout` and `halt` only when
nothing else is ready to send in the Play Console. Before every real commit (never
on a dry run) the lane logs "Committing the edit: Play also sends for review any Play
Console changes already ready to send".

A commit also decides what happens to changes Google is still reviewing. `promote`
and `set_rollout` fail when Play has changes in review, including the train's own
previous promote if Google hasn't approved it yet. Wait for the review, or rerun with
`cancel_review:true` to cancel it on purpose and resubmit everything. `halt` always
cancels a review in progress, since stopping a rollout must not wait for one. Without
this, every commit would cancel and restart the review, and a rollout step due during
a slow review would skip the stage before it.

The Play production lanes also never let a commit sit unsent in the Console. After a
rejected update, Play can refuse to send changes for review automatically and asks
for `changesNotSentForReview=true`. supply's default would then retry the commit that
way, so the rollout would wait in the Console while the lane reported it committed.
`play_production` in `apps/mobile/fastlane/Fastfile` turns that off
(`PLAY_COMMIT_POLICY`), and no `SUPPLY_*` environment variable turns it back on. The
lane fails with Play's message, deletes the edit and prints no `DRAFTO_RESULT`. The
deleted edit leaves nothing to send, so make the change by hand: in the Play Console,
create the production release (or the rollout change) the lane asked for, then send
it for review from _Publishing overview_.

#### Country targeting

Play allows country targeting only on an `inProgress` production release. A release
staged in some countries (set up in the Play Console) keeps its countries while its
rollout is raised, so a raise never adds countries. When the release is completed
(`rollout:1`, from `promote` or `set_rollout`) or halted, the lane drops the
targeting, since Play would refuse the release otherwise, and logs the countries it
held. A halted release resumed with `set_rollout resume:true` does not get them
back: it resumes in every production country at the fraction you pass. Before you
resume a release that was staged in some countries, confirm which countries it
should reach (the halt run logged the ones it dropped: "Version code N was staged
in … only", or "Version code N was staged in … plus the rest of the world
(includeRestOfWorld: true)"). Then resume it in the Play Console, setting those
countries there, not with the lane. When the line names the rest of the world, turn
rest-of-world back on there too. If you cannot confirm the intended countries, leave
it halted.

> **Why the lane drives the Play edit itself.** In fastlane 2.242.0 neither
> `upload_to_play_store` path can promote an older internal-track build. With
> `track: "production", version_code:, rollout:` and every upload skipped, supply
> only looks for a release that is already on production, so a first promote fails
> with "Unable to find the requested release". With `track_promote_to: "production"`,
> it only sees the release internal serves now, and the next pre-merge beta replaces
> that. So `PlayRelease.promote` (`apps/mobile/fastlane/play_release.rb`) opens an
> edit, checks the bundle exists, writes the production release and commits, or
> only validates on a dry run. Any refusal or error deletes the edit.

### Staged rollout on Google Play production (rollout, halt, status)

```bash
cd apps/mobile && pnpm release:status:android                                   # read-only
cd apps/mobile && pnpm release:rollout:android version_code:95 rollout:0.5       # raise to 50%
cd apps/mobile && pnpm release:rollout:android version_code:95 rollout:1         # complete: everyone
cd apps/mobile && pnpm release:halt:android version_code:95                      # stop the rollout
cd apps/mobile && pnpm release:rollout:android version_code:95 rollout:0.5 resume:true   # resume a halted release
```

- **`release:status:android`** (`fastlane android release_status`) lists the
  production track's releases: their version codes, status and rollout fraction. It
  changes nothing.
- **`release:rollout:android`** (`fastlane android set_rollout`) raises the staged
  rollout of a code that is already on production, or completes it at `rollout:1`.
  `version_code:` and `rollout:` are required. Asking again for the staged fraction
  the release already has changes nothing (`changed: false`). `rollout:1` always
  completes the release, even one staged at a fraction within rounding of 1. It
  refuses:
  - to lower a rollout, or to narrow a completed release (Play can do neither; halt it
    instead);
  - a code that is not on production, or is only a draft there (promote it first);
  - a **halted** release, unless you pass `resume:true`. Someone halted it on purpose,
    so resuming it has to be a deliberate step. A resumed release goes to every
    production country (see [Country targeting](#country-targeting));
  - any resume of a halted release while a newer non-draft release is on
    production. Play then allows only a resume to everyone, which this lane cannot
    write without dropping the newer release. Halt or raise the newer release instead,
    or resume the halted one from the Play Console;
  - a release that also holds other version codes. Raising or resuming it would give
    those unchecked codes to more users too.
- **`release:halt:android`** (`fastlane android halt`) halts the production release
  of a code. No new user gets it, and users who have it keep it. An `inProgress`
  release keeps its fraction, and a completed one can be halted too. Halting a halted
  release changes nothing. A code that is not on production, or is only a draft, is
  refused. A release that holds other codes as well is halted whole, since stopping a
  rollout gives nobody a build. Halting drops the release's
  [country targeting](#country-targeting).
- `halt` refuses a **completed** release when a newer non-draft production release
  (halted or `inProgress`) holds a higher version code, and names that release. While
  a newer release is halted, Play lists the release serving in its place (its
  _serving fallback_) as the completed one and cannot halt it. Under a newer staged
  rollout, the completed release serves every user outside the rollout. Either way,
  halt or resume the newer release instead, or ship a fixed, higher version code.
  Play also refuses to halt the first completed release on a track. The track does
  not show that case, so it fails with Play's own error.

`set_rollout` and `halt` also take `dry_run:true`, which validates without
committing. `promote` and `set_rollout` take `cancel_review:true` (see
[Play commits the whole app](#play-commits-the-whole-app-not-one-edit)). All four lanes need the Play service account key
(`apps/mobile/google-play-service-account.json`, or
`GOOGLE_PLAY_SERVICE_ACCOUNT_KEY_PATH`) and print a
[`DRAFTO_RESULT`](#lane-results-for-scripts-drafto_result) line.

### Release to Google Play production track

```bash
cd apps/mobile && pnpm release:prod:android
```

This lane **rebuilds** from source and uploads a new bundle straight to production.
Prefer [`promote`](#promote-a-tested-internal-track-build-to-production-promote),
which ships the bundle testers already ran.

The production lane does **not** write generated release notes. On production they
would become the public listing's "What's new", and the generator only sees commits
since the last tagged build (usually the last internal beta), not since the last
production release. Write the production notes on the release in the Play Console.
Earlier versions of the lane sent a production run's notes to the internal track by
mistake, so the lane has never written the public listing.

### Android build prerequisites

- `android/local.properties` must have `sdk.dir` pointing to the Android SDK (e.g., `/Users/jakub/Library/Android/sdk`)
- **JDK 17–24.** The Gradle 9.0.0 wrapper that `expo prebuild` generates [supports running only on JDK 17–24](https://docs.gradle.org/9.0.0/userguide/compatibility.html). Gradle runs on `JAVA_HOME`, else `/usr/bin/java` (the newest installed JDK). The bounds are `GRADLE_MIN_JDK`/`GRADLE_MAX_JDK` in `apps/mobile/fastlane/Fastfile`; revisit them when an Expo/RN upgrade bumps the wrapper.
  - **Fastlane Android lanes pick one automatically.** An in-range `JAVA_HOME` is kept. Otherwise the lane scans `/Library/Java/JavaVirtualMachines`, `~/Library/Java/JavaVirtualMachines`, Homebrew `openjdk` formulae, Android Studio's bundled JBR and `~/.gradle/jdks`, and picks JDK 21, else 17, else the newest in range. If none is in range it only warns (fix: `brew install --cask temurin@21`).
  - **`pnpm android` / `pnpm android:release-local` don't**, so export a JDK 17–24 home first, e.g. Android Studio's bundled JBR: `export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"` (its version is in that directory's `release` file).
  - **Too-new JDK signature:** `Failed to apply plugin 'com.facebook.react.rootproject'` → `Unsupported class file major version 70` (70 = JDK 26).
- `_JAVA_OPTIONS='--enable-native-access=ALL-UNNAMED'` silences JDK 24+ native-access warnings (set by the Fastlane lane and `android:release-local`)
- Google Play service account key: `apps/mobile/google-play-service-account.json` (gitignored)
- Android upload keystore: `~/drafto-secrets/drafto-release.keystore` (env var `ANDROID_KEYSTORE_PATH`)
- Signing config injected via Expo config plugin (`plugins/with-android-signing.js`)
- Build numbers (version codes) auto-incremented from the highest version code on any Google Play track (see [closed testing](#release-to-google-play-closed-testing-alpha))

#### Google Sign-In (Android OAuth client)

`@react-native-google-signin/google-signin` uses the legacy Google Sign-In for Android API, which
authenticates the caller by **package name + signing-certificate SHA-1** rather than by any value
baked into the build. A build can therefore be green, correctly configured in-repo, and still fail
at runtime — the symptom is `ApiException` status **10** (`DEVELOPER_ERROR`), surfaced in the app as
`Google Sign-In failed (code 10): this build is not registered with Google…`.

Background facts that shape the fix:

- `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` stays as-is — the **Web** client is what `requestIdToken()` and
  Supabase's Google provider consume. The Android client is registration-only; it is never named in
  the app config, has no client secret, and its ID is not copied anywhere.
- Because the app embeds nothing about the Android client, **no rebuild and no new Play upload are
  needed** to fix status 10. The check happens Google-side against the (package name, SHA-1) pairs
  registered in the project, so the already-installed build starts working once the registration
  exists.
- Google matches **one Android client per (package name, SHA-1) pair**. Store builds and
  locally-installed release APKs are signed by different keys, so both need their own client.
- There is **no** `google-services.json`, no Google Services Gradle plugin, and no
  `default_web_client_id` resource in this repo — none are needed with this library.
- `androidClientId` is **not** a valid `GoogleSignin.configure()` parameter in v16 (the library
  `console.error`s on it). `apps/mobile/src/lib/oauth.ts` correctly passes only `webClientId` and
  `iosClientId`.

##### Fix procedure (operator, one-time)

All of this is Google Cloud Console / Play Console work — it cannot be done from this repo, and no
code change makes Android Google sign-in succeed without it.

1. **Collect the Play App Signing SHA-1** (covers every build installed from Play — internal track,
   closed testing, production). Play Console → the Drafto app → **Test and release → Setup → App
   signing** → copy the SHA-1 under **"App signing key certificate"**. This is the key Play re-signs
   with; because `pnpm release:beta:android` / `release:prod:android` upload an **AAB**
   (`fastlane/Fastfile`, `upload_to_play_store`), it — not the local upload key — is the certificate
   the GMS layer sees on device.

2. **Collect the upload-key SHA-1** (covers `pnpm android:release-local` APKs installed by hand):

   ```bash
   keytool -list -v -keystore "${ANDROID_KEYSTORE_PATH:-$HOME/drafto-secrets/drafto-release.keystore}" \
     | grep -E "Alias name|SHA1:"
   ```

   Or read it straight off a built artefact, which is the more reliable check because it reports the
   certificate actually used:

   ```bash
   apksigner verify --print-certs \
     apps/mobile/android/app/build/outputs/apk/release/app-release.apk | grep -i "SHA-1"
   ```

   As of `versionCode` 41 this was `D0:2C:9C:C9:A5:44:3E:61:62:9F:D8:5B:FC:8D:19:89:3F:CA:A5:3B`
   (blank DN, exported from EAS when builds moved local — see
   [ADR-0016](../adr/0016-local-fastlane-builds.md)). Re-derive
   it rather than trusting that value if the keystore is ever rotated.

3. **Register each SHA-1 as its own Android OAuth client.** Google Cloud Console → project
   `235950201348` → **APIs & Services → Credentials → Create credentials → OAuth client ID** →
   application type **Android**, then:
   - Package name: `eu.drafto.mobile` (must match `android.package` in `apps/mobile/app.config.ts`).
   - SHA-1 certificate fingerprint: the value from step 1.
   - Name it something like `Drafto Android (Play app signing)`.

   Repeat for the step-2 upload-key SHA-1, named e.g. `Drafto Android (upload key)`.

   The client **must live in project `235950201348`** — the same project as the Web client in
   `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`. `requestIdToken(webClientId)` only honours an Android
   registration from the Web client's own project; an Android client in a different project is
   silently ignored and status 10 persists.

4. **Do not touch anything else.** Leave the Web client, the OAuth consent screen, and the Supabase
   Google provider alone — web sign-in already works, which proves all three are correct. The ID
   token's audience stays the Web client either way.

##### Verifying the fix

Registration propagates Google-side in minutes (Google documents up to a few hours). Then, on the
device that failed, **without reinstalling**:

1. Reopen Drafto and tap **Google** on the login screen.
2. Success = the account picker completes and the app signs in. Failure = the banner still names a
   code.
3. If the banner still says `code 10` after an hour, the mismatch is real: re-check the package name
   for typos, confirm the client is in project `235950201348`, and re-read the SHA-1 off the exact
   artefact under test (step 2's `apksigner` command) rather than the keystore. Clearing Google Play
   services' cache on the device (Settings → Apps → Google Play services → Storage → Clear cache)
   rules out a stale local GMS cache.

Field diagnostic on a connected device:

```bash
adb logcat -c && adb logcat | grep -iE "GoogleSign|ApiException|DEVELOPER_ERROR|ReactNativeJS"
```

Look for `Status{statusCode=DEVELOPER_ERROR}`. The app also logs every native failure as
`[oauth][google] sign-in failed` (visible via `adb logcat -s ReactNativeJS:V`), and the on-screen
banner carries the status code, so a cable is not strictly required.

### App Links (Android) and Universal Links (iOS)

`https://drafto.eu/notebooks/*` and `/notes/*` open the app on both platforms, but only on the apex host ([ADR-0074](../adr/0074-app-links-verify-on-apex-only.md)). `www.drafto.eu` is a redirect domain, and the verifiers don't follow redirects. The association files live in `apps/web/public/.well-known/`:

- `assetlinks.json` lists the SHA-256 of the **Play App Signing key** (Play Console → Test and release → Setup → App signing, which also shows a ready-made Digital Asset Links snippet) and of the **upload key** (`keytool -list -v` on the upload keystore). Update it if either key changes.
- `apple-app-site-association` names `4J2USPSG2U.eu.drafto.mobile`.

Check them after a deploy:

```bash
curl -s "https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://drafto.eu&relation=delegate_permission/common.handle_all_urls"
# statements[] names eu.drafto.mobile and there is no errorCode
curl -s https://app-site-association.cdn-apple.com/a/v1/drafto.eu   # Apple's CDN copy; may lag ~24h

# On a device with a Play build installed:
adb shell pm verify-app-links --re-verify eu.drafto.mobile
adb shell pm get-app-links eu.drafto.mobile   # drafto.eu: verified
```

Only Play builds and APKs signed with the upload key verify. A debug build (`pnpm android`, Maestro) is signed with the Android debug keystore, so its links open in the browser, which is expected. To test link handling on one, approve the domain by hand: `adb shell pm set-app-links-user-selection --user cur --package eu.drafto.mobile true drafto.eu`.

Play Console → Deep links reports on the build on the track it checks. A host removed from the intent filter stays listed until a build without it reaches that track.

## Google OAuth branding

The Google account chooser shows the app as whatever the **Branding** page of Cloud project
**Drafto Play Store** (`drafto-play-store`, number `235950201348`; it owns the Web, iOS and Android
OAuth clients) says, but only once that branding is **verified**. Until then, Google shows the
redirect URI's host instead. For the Supabase-hosted flow (web, and macOS through
[ADR-0044](../adr/0044-desktop-auth-web-handoff.md)) that host is
`tbmjbxxseonkciqovnpl.supabase.co`, so the chooser read "continue to tbmjbxxseonkciqovnpl.supabase.co".
This is Google-console work. No build or release changes it.

Brand verification is free. The configuration, done once and kept in sync:

- **Search Console:** `drafto.eu` is verified as a domain property by a DNS TXT record at GoDaddy.
  Do not remove that record: the Resend and Zoho records sit next to it, and Google re-checks
  ownership.
- **Google Auth Platform → Branding:**
  - App name **Drafto**.
  - The app icon as a 120×120 logo.
  - User support email.
  - Home page `https://drafto.eu`.
  - Privacy policy `https://drafto.eu/privacy`.
  - Authorized domains `drafto.eu` and `supabase.co`. The Web client's redirect URI is
    `https://tbmjbxxseonkciqovnpl.supabase.co/auth/v1/callback`, so `supabase.co` has to be listed.
- **Audience:** External, **In production**. **Data access:** only `openid`, `email` and `profile`.
  These are non-sensitive, so there is no data-access review.

What Google checks, and how this repo meets it:

- **The home page must be public, describe the app, and link the privacy policy.** Signed-out
  `https://drafto.eu` is the landing page (`apps/web/src/app/welcome/page.tsx`, served at `/` by a
  middleware rewrite; see [ADR-0050](../adr/0050-public-landing-page-via-middleware-rewrite.md)). It
  describes Drafto and links Privacy Policy and Support through `LegalLinks`. The auth pages' footer
  in `apps/web/src/app/(auth)/layout.tsx` repeats both. Keep them if either page is redesigned
  (`e2e/landing.spec.ts` checks the landing page). The privacy policy itself must stay on `drafto.eu`.
- **`supabase.co` cannot be verified by us.** If Google flags it, reply on the Trust & Safety thread
  (it arrives by email to the project owner) that `supabase.co` is the domain of Supabase, our
  third-party authentication provider, which hosts the OAuth callback. Other Supabase projects report
  approval this way.
- **Re-verification.** Editing the Branding page while a review is running is blocked; cancel the
  review first. Changing the app name, logo or home page later triggers a fresh review.

The paid alternative is a Supabase custom domain (e.g. `auth.drafto.eu`), which would make the
redirect host ours. It needs the Pro plan plus the Custom Domain add-on, so it is not adopted
(infrastructure cost discipline in `CLAUDE.md`). Reach for it only if Google refuses verification.

## iOS

- App Store Connect App ID: `6760675784`
- Apple Developer Team ID: `4J2USPSG2U`
- Signing: Fastlane match with a private Git repo for certificates and provisioning profiles
- Build numbers auto-incremented from TestFlight's latest build number

### Release to TestFlight

```bash
cd apps/mobile && pnpm release:beta:ios
```

What it does: `expo prebuild` → `match` (fetch signing creds) → `gym` (build IPA) → `pilot` (upload to TestFlight) → post release notes.

### Submit a tested TestFlight build for App Store review (`promote`)

```bash
cd apps/mobile && pnpm release:promote:ios
```

Submits the **exact binary TestFlight users already validated** — it does not
rebuild, and runs no `expo prebuild`, CocoaPods or `gym`.

What it does: resolve the newest iOS build of `apps/mobile/package.json`'s `version`
(or the `build_number:` you pass) → refuse if App Store Connect reports that build
as a **definitive** state other than `VALID` (still processing); if the
processing-state lookup itself fails — API shape change, transient 5xx, app record
not found — warn and continue, so a broken diagnostic can't make the lane unusable
→ set the release type and phased release on the App Store version → `deliver` with
`skip_binary_upload: true`, no metadata and no screenshots, carrying the
export-compliance and content-rights answers → submit for review.

Defaults: `submit:true`, `phased_release:true`, `automatic_release:false` — so you
press **Release This Version** yourself once Apple approves. Override via fastlane:

```bash
cd apps/mobile && bundle exec fastlane ios promote build_number:42         # a specific build
cd apps/mobile && bundle exec fastlane ios promote submit:false            # dry run: resolve + validate only
cd apps/mobile && bundle exec fastlane ios promote automatic_release:true  # release the moment Apple approves
cd apps/mobile && bundle exec fastlane ios promote phased_release:false    # all users at once instead of 7-day phasing
cd apps/mobile && pnpm release:promote:ios build_number:92 require_tag:true  # refuse unless mobile@<version>+ios.92 exists
```

`require_tag:true` needs `build_number:` and refuses a build without its
`mobile@<package.json version>+ios.<build>` tag, before App Store Connect is
called; see [the tag guard](#release-tag-guard-require_tag). It is off by default,
so a plain `pnpm release:promote:ios` behaves as before. Once the lane succeeds, its
last result line is
`DRAFTO_RESULT {"platform":"ios","version":"1.8.0","build":"92","submitted":true,"phasedRelease":true,"automaticRelease":false}`.
`submitted` is `true` only when App Store Connect showed the review submission for
that version. When that lookup failed, the lane still succeeds (`deliver` returned
cleanly) but reports `"unverified"`, so a script must compare `submitted === true`
rather than test it for truthiness. With `submit:false`, `submitted` is `false`
([`DRAFTO_RESULT`](#lane-results-for-scripts-drafto_result)).

> **The lane sets the release type and phased release itself, not through
> `deliver`.** `deliver` reads `automatic_release` and `phased_release` in exactly
> one place — `Deliver::UploadMetadata#upload` — and that method returns on its
> first line when `skip_metadata` is set, which a promote run always sets. Passed
> to `upload_to_app_store` they apply nothing. So the lane patches App Store
> Connect directly (`releaseType` = `MANUAL`/`AFTER_APPROVAL`, plus creating or
> deleting the phased release) **before** submitting, while the version is still
> _Prepare for Submission_. This matters: App Store Connect preselects
> _Automatically release this version_, so without it a run that printed
> "Release: manual" would go public the moment Apple approved. A failure here is a
> hard stop — nothing has been submitted yet, so just fix it and re-run.
>
> It also needs the version to exist: if there is no editable version for
> `package.json`'s `version`, the lane creates a bare one (exactly as `deliver`
> would) — but a bare version has no description or screenshots, so create and fill
> the version page in App Store Connect first.

> **An update needs "What's New" first.** The lane sets no metadata, and Apple
> refuses to submit an update whose version has no _What's New in This Version_
> text: the run selects the build and then stops with `appStoreVersions … is not
in valid state` and `You must provide a value for the attribute 'whatsNew'`.
> Nothing has been submitted then. Fill it in on the version page (or through the
> App Store Connect API) and re-run. A `submit:false` dry run doesn't catch it.

> **Precheck warns; the lane confirms the submission.** `deliver` runs fastlane
> precheck before it submits, at `deliver`'s default `:warn` rule level, so
> precheck's findings print as warnings and never stop the submission. Since
> fastlane 2.242.0, `deliver` skips the submission without raising if precheck
> does block, which only happens if someone raises the rule level to `:error`:
> in a lane, or by exporting `DELIVER_PRECHECK_DEFAULT_RULE_LEVEL=error` in the
> environment the lane runs in. So after every submitting upload (`promote`,
> and `production submit:true`, on iOS and macOS) the lane asks App Store
> Connect for a review submission for that version on that platform
> (`assert_submitted_for_review!`), checking up to four times a few seconds
> apart. A submission for another version, such as an older rejected one,
> doesn't count. If App Store Connect answers and has none, the lane fails with
> "was NOT submitted for review"; the `deliver` output above that line says
> why. If the lookup itself fails, the lane only warns and names the version to
> check in App Store Connect, and `promote` reports `submitted: "unverified"`. On
> macOS, precheck checks the iOS version of the shared `eu.drafto.mobile` app,
> because `deliver` passes it no platform when it signs in with an API key.

> **`submit:false` is a dry run, not a way to stage a build.** `deliver` uses
> `build_number` only when it submits (`Deliver::SubmitForReview#select_build` is
> the only caller of `select_build`), so with `submit:false` the lane resolves and
> validates the build, ensures the App Store version exists and runs precheck — and
> attaches **nothing** to the version. The export-compliance / content-rights
> answers travel with the submission too, so they also only land on `submit:true`,
> and `phased_release:` / `automatic_release:` are deliberately not applied on a dry
> run. Use it to check the build the real run would pick; select a build by hand in
> App Store Connect if that is what you want.

Run by hand, the lane changes no store metadata: `skip_metadata` / `skip_screenshots`
are on, so everything on the version page is whatever App Store Connect holds.

### Store texts in the promote lanes

The release train saves "What's New" and the listing texts to the stores
([ADR-0132](../adr/0132-release-train-writes-the-store-texts.md); what the operator
sees is in [dark-factory.md → Store texts](../features/dark-factory.md#store-texts)).
The listing texts live in the repo, one file per language:

| File                                             | Used for                                                                                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/mobile/store/metadata/{en-US,pl-PL}.json`  | iOS. `googlePlay` holds Google Play's title and descriptions. `name`, `subtitle` and `privacyUrl` also apply to the Mac, because App Store Connect keeps them per app |
| `apps/desktop/store/metadata/{en-US,pl-PL}.json` | The Mac App Store's description, keywords, promotional text, support and marketing links                                                                              |

Screenshots, review information, age rating, privacy answers and pricing stay manual.

- **Reading:** `pnpm release:texts:ios`, `pnpm release:texts:android` (in `apps/mobile`)
  and `pnpm release:texts` (in `apps/desktop`) print the store's current texts in
  `DRAFTO_RESULT` under `texts`. They change nothing.
- **Saving:** the three `promote` lanes take `texts:<sha256>`, which names
  `store-texts-<sha256>.json` in `DRAFTO_STORE_TEXTS_DIR`. Only the train writes that
  file, after the approval. The lane checks the hash, the platform and the version,
  writes only the fields that differ, reads them back and compares, all before it
  submits. On Play this happens inside the release's own edit, so a refusal commits
  nothing.
- **Refusing:** a "What's New" identical to the previous version's, a language nobody
  approved, a store text that changed since the Release issue showed it, a text the
  store turns down, or one that reads back differently. The lane then fails with
  `DRAFTO_RESULT {"platform":…,"textsRefused":[…]}` and submits nothing.
- **After a Play commit** the lane reads the texts once more. A difference there comes
  as `textsMismatch` in a successful result: the edit is already committed, so nothing
  is undone and the train goes on. It comments on the Release issue; check the texts in
  Play Console.
- **App Store Connect locks the name, subtitle and privacy link** while either app is
  in review. The lane refuses only when it would have to change one of them.

### App Store status and phased release (iOS)

```bash
cd apps/mobile && pnpm release:status:ios                                 # the package.json version
cd apps/mobile && pnpm release:status:ios version:1.8.0                   # read-only
cd apps/mobile && pnpm release:phased:ios action:pause version:1.8.0      # pause automatic updates; manual App Store downloads continue
cd apps/mobile && pnpm release:phased:ios action:resume version:1.8.0
cd apps/mobile && pnpm release:phased:ios action:complete version:1.8.0   # end phasing: all automatic updates get it now
```

Neither lane builds or submits anything. Both need the App Store Connect API key
(`ASC_API_KEY_ID`, `ASC_API_ISSUER_ID`, `ASC_API_KEY_P8_PATH`). `version:` defaults to
`apps/mobile/package.json`'s version and must be `x.y.z`.

- **`release:status:ios`** (`fastlane ios release_status`) reports the iOS App Store
  version's state, the build attached to it, its release type and its phased-release
  progress. It changes nothing. iOS and macOS share one App Store Connect app, so
  the lane filters by platform in the request and again on the results: the other
  platform's version never matches. `appStoreState` is App Store Connect's
  `appStoreState` (for example `WAITING_FOR_REVIEW`, `PENDING_DEVELOPER_RELEASE`,
  `READY_FOR_SALE` once released, or `REJECTED`). If Apple leaves that deprecated
  field out, the lane derives it from `appVersionState`, mapping
  `READY_FOR_DISTRIBUTION` to `READY_FOR_SALE` and `PROCESSING_FOR_DISTRIBUTION` to
  `PROCESSING_FOR_APP_STORE`. Every other name passes through unchanged. When App
  Store Connect has no such version, `appStoreState` is `null`. A failed lookup, or
  a missing app record, fails the lane: it never reports "no version" when it could
  not look.
- **`release:phased:ios`** (`fastlane ios phased_release`) pauses, resumes or
  completes the version's phased release through App Store Connect's phased-release
  API. `action:` is required.

| `action:`  | Allowed from       | Already there         | Refused from           |
| ---------- | ------------------ | --------------------- | ---------------------- |
| `pause`    | `ACTIVE`           | `PAUSED`: no change   | `INACTIVE`, `COMPLETE` |
| `resume`   | `PAUSED`           | `ACTIVE`: no change   | `INACTIVE`, `COMPLETE` |
| `complete` | `ACTIVE`, `PAUSED` | `COMPLETE`: no change | `INACTIVE`             |

`INACTIVE` means the version is not released yet, and its phased release starts
when it is. A request for the state the release is already in succeeds with
`changed: false`, so retrying it is harmless. A version with no phased release (every
user gets it at once), or no such version, is refused. After a change, the lane fails
unless App Store Connect then reads the target state. The change may still take
effect, so check `release:status:ios` before you run it again.

> **Phasing limits automatic updates only.** Once a version is released, anyone can
> update to it by hand from the App Store, during a phased release and while it is
> paused, and new installs get it too. `pause` stops the version going out through
> automatic updates. It does not withdraw the build, and the App Store cannot serve an
> older version. To contain a bad version, ship a fixed build (request expedited review
> if needed). `complete` ends the phasing, so every automatic update gets the version.
> It was already available to anyone who updates by hand.

### Release to App Store (rebuild — hotfix path)

```bash
cd apps/mobile && pnpm release:prod:ios
```

Rebuilds from the current source and uses `deliver` instead of `pilot` to **upload**
a new binary to the App Store version. It does **not** submit for review — pass
`bundle exec fastlane ios production submit:true` for that, or submit from App Store
Connect. Note the binary it uploads is one no tester has ever run; prefer `promote`
unless a fresh build is the point.

The lane passes the export-compliance and content-rights answers, but `deliver`
sends them as part of a submission, so on the default upload-only run they never
reach App Store Connect — answer them there when you submit by hand, or run with
`submit:true`. (`add_id_info_uses_idfa` is declared alongside them but is dead in
fastlane 2.242.0, which never sends it; Apple retired that submission question.)
Unlike `promote`, this lane does **not** set the release type or phased release —
`submit:true` submits under whatever App Store Connect holds, which defaults to
_Automatically release this version_. Check that on the version page, or use
`promote`.

### TestFlight notes

- First build requires Apple review (~24-48h), subsequent builds are usually available instantly
- Internal testers are invited via App Store Connect → TestFlight → Internal Testing
- Testers install via the TestFlight app on their iOS device

### First-time iOS setup

```bash
cd apps/mobile && bundle exec fastlane match init
cd apps/mobile && bundle exec fastlane match appstore
```

This configures the certificate repository and creates distribution certificates.

## macOS

- App Store Connect App ID: `6760675784` (shared with iOS — multi-platform app)
- Bundle ID: `eu.drafto.mobile` (shared with iOS)
- Apple Developer Team ID: `4J2USPSG2U`
- Signing: Fastlane match with `platform: "macos"` (same Git repo as iOS certs)
- Build numbers auto-incremented from TestFlight's latest macOS build number

### Release to TestFlight (macOS)

```bash
cd apps/desktop && pnpm release:beta
```

Run it from any checkout, a worktree included, after a plain install, the same as mobile: `pnpm install` → `bash scripts/worktree-bootstrap.sh` → `cd apps/desktop && bundle install` → `pnpm release:beta`. The desktop fossil is retired ([ADR-0067](../adr/0067-desktop-moves-to-react-native-macos-0-83.md)). A checkout whose installed `react-native-macos` doesn't match the declared pin, or whose React isn't 19.2.x, is refused before CocoaPods runs.

A normal beta builds merged `main`: the lane tags the commit `desktop@<version>+<build>`, pushes the tag, and the next release's notes start from it. A pre-merge test build of an unmerged branch runs as `DRAFTO_INTEST_ISSUE=<issue> pnpm release:beta`. The lane then skips the tag and posts the build number on the card. The factory's pre-merge dispatch and the In Test manual commands set the variable.

What it does: validate `apps/desktop/.env.production` points at the prod Supabase project (URL + anon key) → **inject `.env.production` into the build environment** (`process.env` overrides the `.env` file in react-native-dotenv, the same approach mobile uses) → **dependency preflight** (installed `react-native-macos` equals the declared pin, React is 19.2.x) and `NODE_BINARY` check (see [the gotcha](#macos-dependency-preflight--node_binary)) → CocoaPods install → `match` (fetch macOS signing creds) → sync version from `package.json` → `build_mac_app` (signed `.app`; `skip_package_pkg: true`) → **verify the compiled JS bundle references the prod Supabase project and not dev** → sign the `.pkg` via `productbuild` → `upload_to_testflight` → post release notes.

> The lane aborts before upload if `.env.production` is missing or doesn't point at prod, or if the compiled bundle still references the dev project. This is what prevents shipping a dev-pointed "production" build (the cause of 0.3.2 build 28 connecting to the dev Supabase project — the old `.env`-copy approach was silently overridden by the environment). `mac production` shares the same checks.

> The lane writes the build number, version and signing settings into `macos/Drafto-macOS/Info.plist` and `macos/Drafto.xcodeproj/project.pbxproj` before building. `beta` and `production` restore both files afterwards, whether the build succeeded or failed, so the checkout stays clean and the next `git pull` is not blocked. A file that already had uncommitted edits when the lane started is left alone. `Podfile.lock` is never restored: if CocoaPods rewrites it, the pods really changed, so commit it. The committed lock must match what `pod install` produces after a clean `pnpm install` of the committed `pnpm-lock.yaml`, because that is what ships. If a release rewrites it without a dependency change, the build machine's `node_modules` is usually stale: run `pnpm install` and build again rather than committing the drift. #618 is the cautionary case: a lock regenerated from a different install moved `react-native-keychain` to 10.0.0, and every release then rewrote it back to 9.2.3. `react-native-keychain` stays pinned exactly in `apps/desktop/package.json`.

### Submit a tested TestFlight build for Mac App Store review (`promote`)

```bash
cd apps/desktop && pnpm release:promote
```

Same contract as [the iOS lane](#submit-a-tested-testflight-build-for-app-store-review-promote),
with App Store Connect's `osx` platform and the version read from
`apps/desktop/package.json`.

> **This lane compiles nothing.** It runs no CocoaPods, no Metro and no
> `build_mac_app`, so it needs no `pnpm install` and skips the dependency
> preflight. `pnpm release:promote` is safe from any checkout that has the Ruby
> gems installed (`cd apps/desktop && bundle install`). The lanes that _build_
> macOS (`release:beta`, `release:production`) need an up-to-date `pnpm install`
> first.

```bash
cd apps/desktop && bundle exec fastlane mac promote build_number:57
cd apps/desktop && bundle exec fastlane mac promote submit:false            # dry run: resolve + validate only
cd apps/desktop && bundle exec fastlane mac promote automatic_release:true  # release the moment Apple approves
cd apps/desktop && bundle exec fastlane mac promote phased_release:false    # all users at once instead of 7-day phasing
cd apps/desktop && pnpm release:promote build_number:112 require_tag:true  # refuse unless desktop@<version>+112 exists
```

Release type and phased release are patched onto the macOS version the same way as
[on iOS](#submit-a-tested-testflight-build-for-app-store-review-promote), before the
submission, and the same "create and fill the version page first" precondition
applies.

`require_tag:true` works as on iOS, with the tag
`desktop@<apps/desktop/package.json version>+<build>` (see
[the tag guard](#release-tag-guard-require_tag)). The lane's last result line is
`DRAFTO_RESULT {"platform":"macos",…}`, with the same keys as iOS.

### Mac App Store status and phased release

```bash
cd apps/desktop && pnpm release:status version:0.6.0                    # read-only
cd apps/desktop && pnpm release:phased action:pause version:0.6.0       # pause automatic updates; manual App Store downloads continue
cd apps/desktop && pnpm release:phased action:resume version:0.6.0
cd apps/desktop && pnpm release:phased action:complete version:0.6.0    # end phasing: all automatic updates get it now
```

`fastlane mac release_status` and `fastlane mac phased_release` match the
[iOS lanes](#app-store-status-and-phased-release-ios): the same options, the same
state mapping and the same phased-release transitions. The same limit applies:
phasing only governs automatic updates, so a paused version can still be downloaded
by hand from the Mac App Store ([details](#app-store-status-and-phased-release-ios)).
The differences:

- They read the macOS App Store version. `version:` defaults to
  `apps/desktop/package.json`'s version. If several macOS versions match, the
  newest wins.
- The `phased_release` result line carries only `platform`, `version`, `action`,
  `previousState`, `changed` and `phasedRelease`, not the `release_status` keys
  ([`DRAFTO_RESULT`](#lane-results-for-scripts-drafto_result)).

Like `promote`, they compile nothing and need only the Ruby gems
(`cd apps/desktop && bundle install`).

### Release to Mac App Store (rebuild — hotfix path)

```bash
cd apps/desktop && pnpm release:production
```

⚠️ **Builds macOS** — run `pnpm install` first, as for `release:beta`; the
dependency preflight refuses a stale checkout. Rebuilds from source and **uploads** a new binary; it does not submit for
review unless you pass `bundle exec fastlane mac production submit:true` — and, as
on iOS, the export-compliance / content-rights answers only travel with a
submission, so an upload-only run leaves them to be answered in App Store Connect,
and the lane never sets the release type (App Store Connect defaults to
_Automatically release this version_). Prefer `promote`.

### Local macOS dev build

```bash
cd apps/desktop && npx react-native run-macos
```

Works from any checkout after `pnpm install` and `bash scripts/worktree-bootstrap.sh`. If Xcode can't find `node`, see [the `NODE_BINARY` gotcha](#macos-dependency-preflight--node_binary): this command doesn't run the Fastfile, so delete `macos/.xcode.env.local` and run `pod install` in `apps/desktop/macos`, which writes it again.

This builds with the bundle id `eu.drafto.mobile`, which shares the sandbox container, and so the local database and session, of the installed TestFlight build. On a machine whose TestFlight build holds real data, build under a bundle id of its own with an ad-hoc signature: [Desktop E2E](../architecture/testing.md#desktop-e2e) gives the `xcodebuild` command.

### macOS build prerequisites

Same ASC API credentials as iOS (`ASC_API_KEY_ID`, `ASC_API_ISSUER_ID`, `ASC_API_KEY_P8_PATH`).

## First App Store release checklist (iOS + macOS)

The `promote` lanes above are everything the repo can automate. The rest is App
Store Connect work no lane can do: agreements, **EU Digital Services Act trader
status** (without it Apple removes the app from EU storefronts), App Information,
App Privacy labels, pricing and availability, per-platform screenshots and
descriptions, the reviewer demo account, and pressing **Submit** / **Release This
Version**.

That checklist lives in
[issue #625 → "Part A: operator prerequisites"](https://github.com/JakubAnderwald/drafto/issues/625)
and is deliberately **not** duplicated here — one copy, one place to correct. Work
through it per platform before the first `promote`.

One item on that list the lane does own: **Version Release** and **Phased Release
for Automatic Updates**. `promote` patches both onto the version every time it
submits, from its `automatic_release:` / `phased_release:` options — so whatever you
picked on the version page is overwritten at submission time. Set them with the lane
options, not in the App Store Connect UI.

Two rejection risks the repo cannot fix for you:

- **Guideline 2.1 — the reviewer can't sign in.** A reviewer who signs up gets an
  empty app, and since open signup ([ADR-0094](../adr/0094-open-signup-with-admin-suspend.md))
  it is active straight away. Keep a reviewer account on prod with a notebook and a few
  notes, and put its credentials in Sign-In Information. Keep App Review Information →
  Notes in step with the app: they carry over to each new version, so text about an
  earlier flow (such as the old "Awaiting Approval" screen) stays there until edited.
- **Guideline 5.1.1(v) — no in-app account deletion.** Implemented in
  [#639](https://github.com/JakubAnderwald/drafto/pull/639), but what matters is
  that the _build you promote_ contains it. Check the version you are submitting,
  not just `main`.

Both platforms share App Store Connect app `6760675784`, so every `promote` and
`production` call passes `platform:` (`ios` / `osx`) and `app_identifier:`
explicitly — without them `deliver` can attach a submission to the other platform's
version.

## App Store screenshots

App Store Connect requires screenshots for each platform: iPhone 6.9" (1320×2868), iPad 13" (2064×2752, because `supportsTablet: true`), and Mac (16:10, 2880×1800). iOS also gets an **iPhone Duo** set: 5 of the outer display (1398×2034) and 5 of the inner display (2007×2853), both under App Store Connect's single `APP_IPHONE_DUO` display type, which takes 10 at most. A version built with the iOS 27.1+ SDK that has them gets the "Made for iPhone Duo" label (see below). They are generated automatically, signed in as the **App Review demo account**, so the listing shows exactly what reviewers see. The output goes to each app's gitignored `fastlane/screenshots/en-US/`.

| Step     | iOS + iPadOS (`apps/mobile`)                                                          | macOS (`apps/desktop`)                |
| -------- | ------------------------------------------------------------------------------------- | ------------------------------------- |
| Generate | `pnpm store:screenshots:ios` (`-- --skip-build` reuses the last simulator build)      | `pnpm store:screenshots`              |
| Upload   | `pnpm store:screenshots:upload:ios`                                                   | `pnpm store:screenshots:upload`       |
| Script   | `store/screenshots/generate-ios.sh` + Maestro flow `store/screenshots/app-store.yaml` | `store/screenshots/generate-macos.sh` |

**Prerequisites:**

- `~/drafto-secrets/app-review-account.txt` with `email: …` and `password: …` lines: the same account that is entered under _App Review Information_ in App Store Connect. It must be approved on prod. The scripts never echo it (override the path with `APPREVIEW_ACCOUNT_FILE`).
- **iOS:** Xcode 27.1+ with the `iPhone 17 Pro Max`, `iPad Pro 13-inch (M5)` and `iPhone Duo` device types, and Maestro (`~/.maestro/bin`). The script uses the simulators of those names and creates any that are missing (for example after the CoreSimulator devices folder moved), on the newest runtime that supports the device. The Duo needs the iOS 27.1+ simulator runtime (`xcodebuild -downloadPlatform iOS`, or Xcode → Settings → Components). The Duo passes fold and turn the simulator through DeviceHub ([testing.md → iPhone Duo simulator](../architecture/testing.md#iphone-duo-simulator)), so the Mac must be unlocked, DeviceHub must be open, and the terminal needs Accessibility access. The script reboots the Duo after the iPhone and iPad passes, and DeviceHub doesn't switch back to it by itself, so `duo-sim.sh` selects it in DeviceHub's sidebar. The script builds a Release _simulator_ app against **prod** (`.env.production`, about 20 min). It refuses to capture if the embedded Expo config doesn't point at the prod Supabase project. Run it from any checkout with an up-to-date `pnpm install`.
- **macOS:** a prod-pointed `Drafto.app` installed (default `/Applications/Drafto.app`, the TestFlight install; override with `DRAFTO_APP`), `cliclick`, and Accessibility + Screen Recording permission for the terminal. Nothing is built, so no `pnpm install` is needed. ⚠️ It **signs the app out** of its current account, but only once its sync status reads "Synced", because desktop sign-out wipes local data. Override with `SCREENSHOT_CONFIRM_SIGN_OUT=1`. It leaves the app signed in as the review account with View → Appearance set to Light. The screen must be unlocked, and the display must fit a 1440×900-point window.

**What gets captured** (all read-only on the review account): notebooks, a notebook's notes, the editor, search and settings on iPhone, iPad and both iPhone Duo displays (`duo-outer-*`, `duo-inner-*`). Maestro can only capture the Duo's outer display, so for each inner shot `store/screenshots/app-store-duo-inner.yaml` opens the screen folded, and the script unfolds the Duo turned sideways (the inner display is tall only with the device in landscape), captures the inner display with `simctl io --display`, saves it as an opaque PNG and checks it with `fills-screen`. Every screenshot is also checked for no alpha channel; on Mac, two notes open in the three-pane view plus search. Light mode, 9:41 status bar. Every PNG's pixel size is checked against the App Store Connect display types. Override the notebook, note or search query with `SCREENSHOT_NOTEBOOK`, `SCREENSHOT_NOTE`, `SCREENSHOT_NOTE_2` (macOS) and `SCREENSHOT_SEARCH`.

**Upload** (`fastlane ios|mac upload_screenshots`) uses `deliver` with `skip_binary_upload`, `skip_metadata` and no `app_version`. It targets whichever version is in _Prepare for Submission_ on that platform and **replaces** that version's en-US screenshots. It builds, edits and submits nothing else, but it changes the store listing, so the factory's beta-only guard (`PROD_DENYLIST` in `scripts/lib/dispatch-release.mjs`) refuses both lanes.

On a window 600 pt or wider (an iPad, the Duo's inner display) the lists, settings and the editor sit in a centred 720 pt column and the auth forms in a 400 pt one ([ADR-0119](../adr/0119-mobile-wide-window-layout-and-ios-sdk-floor.md)), so the iPad and inner-display screenshots show that layout, not a stretched phone one.

### "Made for iPhone Duo"

There is no application: the label appears on the product page once an App Store version **built with the iOS 27.1+ SDK** (every build now, see [iOS SDK floor](#ios-sdk-floor-xcode-271-or-later-iphone-duo)) has **iPhone Duo screenshots**. With the release train on, a card that ships Duo support lands in On Beta, and the train's Release issue submits the version. Before that Release issue is dragged to **Approved**, an interactive session, with the operator's explicit yes because it changes the store listing, runs `pnpm store:screenshots:ios` and then `pnpm store:screenshots:upload:ios` against the version in _Prepare for Submission_. The upload replaces all en-US sets, so the iPhone, iPad and Duo sets must come from one run. Once Apple approves the version, record its version, build and the label in the card's issue log.

## Web (drafto.eu)

Vercel builds every push to `main` as a production deployment. What happens next depends on the dark factory's release train ([ADR-0109](../adr/0109-production-release-train.md)):

- **Train off** (the default): the project's "Auto-assign Custom Production Domains" is on, so each `main` deployment goes live on drafto.eu as soon as it is ready (except after a rollback, see below). Turning the train off doesn't turn it back on: `node scripts/lib/release-train.mjs unstage-web` does, in the order the runbook's [Turning the train off](./factory-runbook.md#turning-the-train-off) gives.
- **Train on** (`FACTORY_TRAIN=1`): auto-assignment is off, so a `main` deployment is **staged**. It runs with the production environment and the production database, behind Vercel's login, and drafto.eu keeps serving the previous one. The train takes the staged deployment of its cut commit as its web candidate. Once the Release issue is approved and every store platform in the train has released, the train promotes that deployment (`POST /v10/projects/{id}/promote/{deploymentId}`, through `scripts/lib/vercel-release.mjs`) and turns auto-assignment off again. Vercel's 201 or 202 only means the request was accepted, so the promote counts as done only once Vercel reports that deployment as production with its alias job finished. `node scripts/lib/vercel-release.mjs promote-status --deployment <dpl_…>` checks the deployment, not one promote attempt. It has no record of when a retry was sent, so right after a retry of the same deployment it can still show the earlier attempt's failed alias job until Vercel registers the retry. Read it again a minute later. A web-only train promotes at once.

Read the state with `node scripts/lib/vercel-release.mjs status` (auto-assignment, the project's production target and its last alias job; while that job runs, the target can name a deployment drafto.eu doesn't serve yet), `node scripts/lib/vercel-release.mjs current-sha` (the commit drafto.eu serves, or `null` when Vercel can't tell, such as after a failed alias job) and `node scripts/lib/vercel-release.mjs find --sha <sha>` (a commit's production deployment). They need the token in `~/drafto-secrets/vercel-release.env`.

On the Hobby plan, a rollback goes only to the immediately previous production deployment: `vercel rollback`, or **Instant Rollback** in the dashboard. A rollback turns auto-assignment off. With the train off, a fix merged after a rollback doesn't go live on its own. Automatic shipping resumes only once you undo the rollback by promoting a deployment (`vercel promote <deployment-url>`, or **Undo Rollback** / **Promote** in the dashboard), which turns auto-assignment back on. With the train on, run `node scripts/lib/vercel-release.mjs ensure-staged` after any promote you do by hand, so the train's deployments stay staged. The factory runbook's [Release train](./factory-runbook.md#release-train) has the setup and the rest.

## Versioning

Version bumps follow semver. Build numbers are auto-incremented by Fastlane — only the user-facing version needs manual bumps.

**With the dark factory's release train on (`FACTORY_TRAIN=1`), the factory owns version bumps, and no feature PR bumps a version.** After each production release it opens and merges a version-only `chore(release)` PR that raises every released app to its next patch version, because App Store Connect closes a released version to new TestFlight builds. When it cuts a train with `feat:` commits touching an app, it first raises that app to the next minor version. The PRs may change only the `version` fields of `apps/mobile/package.json` and `apps/desktop/package.json` (`scripts/lib/release-version.mjs`). A major bump stays a person's call: run `pnpm version:mobile major` or `pnpm version:desktop major` in its own PR. The rules below apply with the train off.

### Mobile versioning

Single source of truth: `apps/mobile/package.json` → `version` (read by `app.config.ts`).

```bash
pnpm version:mobile patch   # Bug fixes, perf, dependency updates with no visible change
pnpm version:mobile minor   # New features, new screens, meaningful UX changes
pnpm version:mobile major   # Breaking changes (e.g., WatermelonDB schema migration requiring fresh install)
```

Commit the changed `package.json` as part of the feature/fix PR. The beta lanes tag the commit they built: `mobile@X.Y.Z+ios.<build>` and `mobile@X.Y.Z+android.<versionCode>` (a pre-merge build, with `DRAFTO_INTEST_ISSUE` set, is never tagged).

### Desktop versioning

Single source of truth: `apps/desktop/package.json` → `version`.

```bash
pnpm version:desktop patch
pnpm version:desktop minor
pnpm version:desktop major
```

The macOS beta lane tags the commit it built `desktop@X.Y.Z+<build>` (never a pre-merge build). With the release train on, a released train also tags its cut `prod/ios@…`, `prod/android@…`, `prod/macos@…` and `prod/web@<sha12>`.

### When to bump

- **Patch**: Bug fixes, performance improvements, or dependency updates that don't change user-visible behavior. Bump in the same PR as the fix.
- **Minor**: New features, new screens, or meaningful UX changes visible to users. Bump in the same PR as the feature.
- **Major**: Breaking changes to local data (e.g., WatermelonDB schema migration requiring a fresh install) or a fundamental redesign. Requires explicit user confirmation before bumping.

### When NOT to bump

- Chore/docs/CI-only changes that don't touch mobile or desktop app code
- Changes only in `apps/web/` or `packages/shared/` (unless the shared change affects mobile/desktop behavior — then bump accordingly)
- Refactors with no user-visible effect

## Automated release notes

Release notes are auto-generated from conventional commits and posted to both stores after each build submission.

### How it works

1. `apps/mobile/scripts/generate-release-notes.sh` extracts `feat:` and `fix:` commits since the newest `mobile@*` git tag that is not on `HEAD`. Tags on `HEAD` are other releases of the same commit (iOS, the Play internal track). `--tag-glob` (repeatable) replaces `mobile@*`; the first glob with a tag not on `HEAD` wins. Play closed testing passes `mobile-alpha@*` then `mobile@*` and tags its builds `mobile-alpha@…`, so its releases never start an internal-track or TestFlight range. The production Android lane posts no generated notes ([why](#release-to-google-play-production-track)).
2. `apps/mobile/scripts/post-release-notes.mjs` posts notes to Google Play (via Publisher API) and TestFlight (via App Store Connect API). For Google Play, `--track internal|alpha|beta|production` picks the track; without it the script uses `GOOGLE_PLAY_TRACK`, else `internal`. The Android lanes pass the track they uploaded to.
3. CI workflows (when functional) call both scripts after successful build+submit. Local Fastlane lanes invoke them directly.
4. After the notes, the Fastlane hook `scripts/comment-released-issues.mjs` posts "Now live" on the support issues closed in this platform's range (not on a pre-merge build; see [the hook's flags](#the-now-live-hook-comment-released-issuesmjs)). It uses the same tag rule, with `--tag-glob 'mobile@*+<platform>.*'` and `mobile@*` as the fallback when this platform has no tag off `HEAD`, so an Android build starts at the last Android release even when an iOS tag is newer. Desktop uses `desktop@*`, newest by creation date and skipping every tag on `HEAD`. The hook runs git from the repository root, because Fastlane starts it inside `apps/mobile` or `apps/desktop`, where the `--paths` filter would otherwise match no commit. If the platform glob falls back to `mobile@*`, it logs a warning; outside a platform's first release that means its tags are missing from the checkout.

### The "Now live" hook (`comment-released-issues.mjs`)

The hook posts `Now live in <track>. <!-- drafto-progress --> <!-- now-live:<platform>:<build> -->`.
The support pipeline forwards that comment to the reporter. `--track` is the only
part the customer reads. `--platform` and `--build` only make the fingerprint, and
an issue is announced once per platform after its latest close, whatever the build.

The beta lanes call it with a tag range:

```bash
node scripts/comment-released-issues.mjs --platform ios --build 92 --track "TestFlight (build 92)" \
  --tag-prefix mobile@ --tag-glob 'mobile@*+ios.*' --paths apps/mobile/,packages/shared/
```

A caller that already knows which issues shipped passes them instead:

```bash
node scripts/comment-released-issues.mjs --issues 812,815,820 --any-label \
  --platform ios-store --build 92 --track "App Store (version 1.8.0, build 92)"
```

- **`--issues <csv>`** is the list of candidate issues. It replaces the tag-range
  walk, so git never runs and `--tag-prefix` / `--paths` are not needed.
  `$DRAFTO_RELEASE_ISSUES` is still added to it. Every entry must be an issue
  number, or the hook exits 1. An empty `--issues=` announces nothing.
- **`--any-label`** (a bare flag; `--any-label=true|false|1|0` also works) drops the
  `support`-label filter, so it can announce on any issue, factory cards included.
  It reads each candidate on its own (`gh api repos/JakubAnderwald/drafto/issues/<n>`)
  for its latest close time. It skips pull request numbers and lists them in
  `skippedPullRequests`. If that lookup fails, it still announces, unless the issue
  already has a notice for that platform. It also works with the tag-range walk.
- **`--platform`** must be one of the beta keys `android`, `ios`, `macos`, or the
  production keys `ios-store`, `macos-store`, `android-store` and `web`. Anything
  else exits 1. The keys are separate platforms (`lib/now-live.mjs`), so a TestFlight
  notice never suppresses the App Store one, nor an App Store notice a later beta
  one. The nightly support runner only looks at the beta keys.
- **`--build`** may hold only letters, digits, `.`, `_`, `+` and `-`, and no `--`,
  so it can't break the fingerprint comment. A build number, version code, sha or
  deployment id fits.
- **Pre-merge builds announce nothing.** When `DRAFTO_INTEST_ISSUE` is set and
  non-empty, the hook checks its arguments and exits 0 without running git or `gh`
  (the result carries `skippedPreMerge`). This is the same test the Fastfiles use to
  skip the release tag. A pre-merge build's head is an unmerged branch, which can
  hold support fixes that are not on `main` yet, so announcing them would be wrong.

The hook prints its result as JSON, `{commented, skipped, skippedNonSupport}`, plus
`skippedPullRequests` with `--any-label`. On an error it prints `{"error": "…"}` to
stderr and exits 1. A failure to post a single comment is logged and doesn't fail
the run.

### Character limits

- Google Play: 500 chars
- TestFlight "What to Test": 4000 chars

### Local usage (after building locally)

```bash
cd apps/mobile
NOTES=$(bash scripts/generate-release-notes.sh --max-chars 500)
node scripts/post-release-notes.mjs --platform android --notes "$NOTES"
```

## Post-merge release flow

**Post-merge is beta, not production.** Per
[CLAUDE.md → Release Authorization](../../CLAUDE.md#release-authorization), TestFlight
and Play-internal builds are pre-authorized and ship without asking; anything that
reaches the public stores needs explicit user approval. When a feature merges to
`main`, the wave is:

- **Web**: Vercel auto-deploys on merge to `main` (no manual step). With the release train on, it stages the deployment instead, and the train promotes it ([Web (drafto.eu)](#web-draftoeu))
- **Android**: `cd apps/mobile && pnpm release:beta:android` → Play internal track
- **iOS**: `cd apps/mobile && pnpm release:beta:ios` → TestFlight
- **macOS**: `cd apps/desktop && pnpm release:beta` → TestFlight (run `pnpm install` after the `git pull` first)

> **One time, after the #558 merge (done):** the primary checkout's first `pnpm install` was to be preceded by a snapshot of the old desktop fossil. That no longer applies: the fossil was already replaced, and post-merge builds on react-native-macos 0.83 have shipped ([`desktop-build-fossil.md`](./desktop-build-fossil.md#one-time-step-the-primary-checkout-done)).

The three store lanes can run concurrently in separate terminals; web deploys on its
own. On the Mac mini, `scripts/lib/dispatch-release.mjs` dispatches exactly these
lanes in two places:

- **Merged support fixes** — `scripts/nightly-support.sh` Phase 4 ships every
  `support` issue fixed in the last 14 days whose PR touched a native app: it
  waits for main CI, builds in the factory's shared beta build roots, waits for
  each lane, and retries on later nights (up to 3 failures). The Fastlane hook's
  "Now live" notice is forwarded to the reporter. See
  [ADR-0042](../adr/0042-nightly-support-runner-owns-beta-dispatch.md) and
  [support-agent.md](../features/support-agent.md#stage-2-releases-nightly-beta-dispatch).
- **Merged factory cards** — the dark factory's `--release` dispatches them only at
  **Phase D**. The factory runs at Phase C today, so a merged factory card still
  needs the manual wave above. (`--release` skips `support` issues; the nightly
  owns those.)
- **The release train** (`FACTORY_TRAIN=1`) replaces the manual wave for factory
  cards. A merged card waits in **On Beta**, the train builds tagged candidates of
  the cut commit through the same lanes, and an approved Release issue ships them to
  the stores and drafto.eu. A session driving a card with `/drive-issue` runs no
  post-merge betas then. See [dark-factory.md → Release train](../features/dark-factory.md#release-train).

Public-store release is a **separate, explicitly approved step**, taken only once a
beta build has actually been tested:

- **iOS**: `cd apps/mobile && pnpm release:promote:ios`
- **macOS**: `cd apps/desktop && pnpm release:promote`
- **Android**: `cd apps/mobile && pnpm release:promote:android version_code:<code>`
  (a staged rollout, raised with `pnpm release:rollout:android`), or promote the
  internal-track release in the Play Console. `pnpm release:prod:android` rebuilds
  instead.

Pass the tested build explicitly (`build_number:` / `version_code:`) with
`require_tag:true` (the Android default), so a pre-merge build can't be promoted by
mistake.

## CI workflows

GitHub Actions workflows exist for Android, iOS, and macOS but are currently non-functional:

- `beta-release.yml` / `production-release.yml` — mobile
- `desktop-beta-release.yml` / `desktop-production-release.yml` — macOS

Known issues:

- **iOS**: Swift 6 concurrency errors on CI Xcode
- **macOS**: Metro bundling hangs

Do not use CI builds until these issues are resolved. All builds run locally via Fastlane.

> The dark factory's Phase-D beta dispatch (`scripts/lib/dispatch-release.mjs`) honours this: it spawns the **local** `pnpm release:beta:*` lanes on the Mac mini, not `gh workflow run`. If/when the CI workflows are fixed, that module's `dispatchLanes` is the single place to switch to `gh workflow run`.

### Required GitHub Secrets (for when CI is fixed)

| Secret                            | Purpose                                  |
| --------------------------------- | ---------------------------------------- |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_KEY` | Google Play service account JSON         |
| `ANDROID_KEYSTORE_BASE64`         | Android upload keystore (base64-encoded) |
| `ANDROID_KEYSTORE_PASSWORD`       | Keystore password                        |
| `ANDROID_KEY_PASSWORD`            | Key password                             |
| `ANDROID_KEY_ALIAS`               | Android signing key alias                |
| `ASC_API_KEY_ID`                  | App Store Connect API Key ID             |
| `ASC_API_ISSUER_ID`               | App Store Connect Issuer ID              |
| `ASC_API_KEY_P8`                  | App Store Connect API private key (.p8)  |
| `MATCH_PASSWORD`                  | Fastlane match encryption passphrase     |
| `MATCH_GIT_PRIVATE_KEY`           | SSH key for match certificate Git repo   |

## Related

- [Local dev setup](./local-dev-setup.md) — first-time machine setup (CLI tools, rbenv, Fastlane)
- [Migrations](./migrations.md) — Supabase migration workflow and safety rails
- [ADR 0011: App Store Deployment Strategy](../adr/0011-app-store-deployment-strategy.md)
- [ADR 0015: Desktop App Technology Choice](../adr/0015-desktop-app-technology-choice.md)
- [ADR 0016: Local Fastlane Builds](../adr/0016-local-fastlane-builds.md)
- [ADR 0040: App Store Promote Lanes](../adr/0040-app-store-promote-lanes.md)
- [ADR 0067: Desktop Moves to react-native-macos 0.83](../adr/0067-desktop-moves-to-react-native-macos-0-83.md)
