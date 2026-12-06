# Desktop (macOS) app — read before any build or release

## Desktop builds like mobile: from any checkout, after `pnpm install`

The desktop app runs `react-native-macos@0.83` on the monorepo's single React 19.2 and
`react-native` 0.83, the same versions mobile uses ([ADR-0067]). A plain `pnpm install` gives one
consistent dependency graph, so desktop builds from any checkout: a worktree, the primary checkout,
or the factory's build root.

The old "fossil" rule is retired. The primary checkout is no longer special: install there like
anywhere else. [ADR-0027] records why it existed (#558).

**A green native build is still not proof it works. Only a TestFlight build that opens a note is.**
A React/JSI mismatch compiles cleanly and then crashes at launch.

## Build and release

```bash
pnpm install                         # at the repo root
bash scripts/worktree-bootstrap.sh   # copies apps/desktop/.env and .env.production
cd apps/desktop && bundle install
pnpm release:beta
```

A normal release builds merged `main`, because the lane tags the commit and pushes the tag. To build an unmerged branch for testing, run `DRAFTO_INTEST_ISSUE=<issue> pnpm release:beta`. The lane then skips the tag and posts the build number on the card.

The Fastfile's `build_and_submit` does three things before CocoaPods runs:

- **Dependency preflight.** The installed `node_modules/react-native-macos` must equal the version
  `apps/desktop/package.json` declares, and `node_modules/react` must be 19.2.x. Otherwise the lane
  stops and tells you to run `pnpm install` at the repo root. This catches a `git pull` with no
  install after it. `assertDesktopDeps()` in `scripts/lib/dispatch-release.mjs` runs the same check
  before the factory spawns a desktop lane.
- **`NODE_BINARY`.** If `macos/.xcode.env.local` is missing, or its `NODE_BINARY` is not an
  executable file, the lane rewrites it from `node -p process.execPath`.
- **Stale Pods.** If `macos/Pods/Manifest.lock` is missing or differs from `Podfile.lock`, the lane
  deletes `macos/Pods` and `macos/build` (`clear_stale_pods_cache!`, the same rule as the factory's
  build roots), so the build runs a full `pod install` and a cold build.

## Rules

- `react-native-macos` is pinned to an exact version, so every native change is a visible diff.
  `react-native` and the `@react-native/*` tooling match the version rnm peers, which is mobile's.
- A native module's codegen spec must parse with rnm's `@react-native/codegen` (0.83). That is why
  `react-native-screens` is pinned to `~4.24.0`: 4.26's Android-only spec fails `pod install` with
  `setToolbarMenuElementOptions must be of type React.ElementRef<>`.
- A native module's macOS sources must compile against rnm 0.83's headers. That is why
  `react-native-svg` is pinned to `15.16.1`: 15.15.x's `RNSVGUIKit.macos.mm` uses `RCTAssert`
  without importing it, and the archive fails (15.16.0 added the import). Mobile keeps its own
  15.15.5, on the 15.15 line Expo SDK 55 bundles, nested under `apps/mobile/node_modules`.
- Commit the `macos/Podfile.lock` a clean `pod install` writes, in the same commit as the change
  that caused it. Its `PODFILE CHECKSUM` is the Podfile's SHA-1, so a Podfile edit needs it too.
- A native bug in React Native goes in a `pnpm patch` under `patches/`, registered in the root
  `package.json`'s `pnpm.patchedDependencies` under a range key that covers the exact pinned version
  (`react-native-macos@~0.83.0`). Never patch it at runtime from `macos/Drafto-macOS/`.
- Re-making the rnm patch with `pnpm patch react-native-macos@0.83.0` → `pnpm patch-commit` has three
  traps (#973). `pnpm patch` didn't apply the existing patch to the copy it opens: apply it
  yourself with `patch -p1 < <repo>/patches/react-native-macos@0.83.0.patch` before editing.
  `pnpm patch-commit` adds a second `patchedDependencies` key for the exact version next to the
  range key: delete just that added line from `package.json` (keep the `~0.83.0` key) and run
  `pnpm install`, so only the lockfile hash changes. And
  its diff can include stray `deleted file mode` entries (`CHANGELOG.md`, `scripts/…`): drop them,
  run `pnpm install` again, and check that the patch has only the hunks you meant.
- The rnm patch has two hunks: `RCTView.m` (#558) and `RCTUISecureTextField.mm` (#973,
  [ADR-0117]). The second makes the password field answer as an `NSSecureTextField`. Without it,
  text typed into a hidden password field never reaches the form, and hiding a focused password
  crashes the app. Drop the hunk once an rnm release fixes microsoft/react-native-macos#3138
  (upstream fix #3141). Until then, check it on every rnm bump with Desktop E2E TEST 0b.
- `@react-native-community/cli` and `@react-native-community/cli-platform-ios` move together, never
  one alone. `use_native_modules!` runs the core's `config`, which builds the macOS config through
  `cli-platform-ios`. A split version is an untested combination.
- Each `react-native-macos` release arrives in Dependabot's `react-native` group PR, together with
  `react-native` and the `@react-native/*` tooling, which must match rnm's `react-native` peer, so
  they stay out of the weekly `minor-and-patch` group. Before it merges, the patch must be re-made
  (minor) or still apply (patch), and a TestFlight build must open a note. CI does not build macOS.
  Dependabot ignores `react-native` and `@react-native/*` minors, so an rnm minor's PR carries rnm
  alone: raise `react-native` (both apps) and the tooling to its peer by hand in that PR. Mobile's
  `react-native` minor is tied to the Expo SDK, so that PR waits for an Expo SDK that supports it.
- macOS has no `tentap` pod: its podspec is iOS-only, so autolinking skips it and tentap uses its
  JS keyboard driver. If a `tentap` pod appears in `macos/Podfile.lock`, the platform filter changed.

Full detail: [ADR-0067] · [`../../docs/operations/builds-and-releases.md`](../../docs/operations/builds-and-releases.md).

[ADR-0027]: ../../docs/adr/0027-desktop-react-version-locked-to-react-native-macos.md
[ADR-0067]: ../../docs/adr/0067-desktop-moves-to-react-native-macos-0-83.md
[ADR-0117]: ../../docs/adr/0117-macos-secure-field-answers-as-nssecuretextfield.md
