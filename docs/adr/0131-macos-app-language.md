# 0131 — The macOS App Follows the Mac's Language, and Its Menu Bar Is Titled from the Catalogue

- **Status**: Accepted
- **Date**: 2026-12-26
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

macOS was the last Drafto app in English only (#1036). [ADR-0130](./0130-native-app-language-choice.md) set how iOS and Android pick a language, keep a choice and save it on the account. The Mac app shares those needs, and differs in three ways:

- It has a menu bar, built in Objective-C++ (`DraftoMenuManager.mm`) with English titles. macOS adds its own items to those menus, and the Find items depend on how they were built ([ADR-0028](./0028-desktop-find-in-note.md)).
- It has no Settings screen. The account actions are in the sidebar's App menu.
- `expo-localization` and SecureStore, which mobile uses, are Expo modules, and the Mac app has no Expo.

## Decision

1. **The rules are ADR-0130's**: the Mac's languages until someone chooses, the choice kept on the device and read before the first frame, and saved on the account as `drafto_lang`, at once or on the next connection.
2. **The code behind the rules is shared.** Saving on the account (`createAccountLanguage`, `updateUserData`) and errors as message keys (`UserMessage`, `LocalizedError`) are in `packages/shared`. Each app passes in its own storage and Supabase client.
3. **React Native's `Settings` reads and stores everything.** It is synchronous access to the app's user defaults, where macOS also keeps the language list (`AppleLanguages`, which includes a language set for one app in System Settings). No new native module.
4. **The setting is a Language section in the App menu**: System default, English and Polski.
5. **The menu bar has no texts of its own.** JavaScript sends a title for every item from the catalogue (`native.menu.*`). The first call builds the menus; a later one renames the same items in place, so the items macOS added, the enabled states, the theme checkmark and the Find items' targets stay as they are.
6. **`CFBundleLocalizations` declares English and Polish**, so macOS shows its own menu items and dialogs in Polish on a Polish Mac and offers the per-app language setting.
7. **ESLint rejects literal text** in `apps/desktop`, as in `apps/mobile`.
8. **The English copy constants in `packages/shared` are gone.** Tests that need the English words read them from the catalogue.

## Consequences

- **Positive**: a Polish Mac gets a Polish window and menu bar from the first frame, and a change applies to both at once.
- **Positive**: mobile and desktop can't drift apart in how a choice reaches the account.
- **Positive**: launch arguments override user defaults, so a script can start the app in English without changing the stored choice.
- **Negative**: what macOS draws itself (the items it adds to the menus, the file picker, the About panel) follows the Mac's language. With a different choice in the app, the two are mixed.
- **Negative**: a change of the Mac's language applies when the app restarts, as in other Mac apps.
- **Negative**: the scripts that drive the app by its English labels must start it in English, or stop with a message.
- **Neutral**: a Polish Mac switches to Polish with this update. English is one choice away.

## Alternatives Considered

- **`Localizable.strings` files for the menu bar.** The usual way on macOS, but a second catalogue with no type check, and a choice made in the app would apply only after a restart.
- **Rebuilding the menus on a language change.** Simpler than renaming, but it drops the items macOS added and has to restore the checkmark and the enabled states.
- **Writing the choice to `AppleLanguages`**, so macOS's own texts follow it too. It needs a restart, and it would overwrite the per-app language set in System Settings.
- **A Language submenu in the menu bar.** Easy to find for some, but signed-in account actions live in the App menu, and the choice belongs next to them.
- **AsyncStorage for the choice.** It answers after the first frame.
