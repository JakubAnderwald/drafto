# 0130 — The iOS and Android Apps Follow the Device's Language, and Send a Choice to the Account

- **Status**: Accepted
- **Date**: 2026-12-26
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

[ADR-0125](./0125-shared-i18n-catalogue.md) put the texts in a shared English and Polish catalogue and [ADR-0127](./0127-polish-public-urls-and-saved-language.md) made the account remember its language for emails. The iOS and Android apps were still English only (#1035). They differ from the web in four ways:

- There is no request to read a language from. The device has a list of preferred languages, and iOS and Android 13+ also have a setting per app.
- The first frame is drawn before any asynchronous storage answers, so a late answer would flash English.
- They work offline, so a choice may be made with no way to tell the account.
- The permission prompts and the store listings are read by the system and the stores, not by our code.

## Decision

1. **Without a choice, the app follows the device**: the first of its languages that Drafto has, else English. `expo-localization` gives the list and re-renders on a change. The matching is the web's (`localeFromTags`).
2. **Both languages are declared to the system** (`supportedLocales` in `app.config.ts`), so the per-app language setting works. While the in-app choice is "System default", the app follows that setting.
3. **The in-app choice is stored on the device**, read synchronously from SecureStore before the first frame, and applies to the whole device, not to one account.
4. **A choice is saved on the account as `drafto_lang`.** It is first marked as pending, per user, and the mark goes away only when Supabase confirms. Launch, sign-in and a returning connection send what is pending. The save goes straight to Supabase's user endpoint, because `auth.updateUser()` stores its own copy of the session when it ends and would undo a sign-out made meanwhile. An account with no language gets the app's; one that has a language keeps it until someone chooses.
5. **The app's own texts are a second catalogue area**, `native.*`, loaded through `@drafto/shared/i18n/native`. The web never imports it, so web pages don't carry it.
6. **An error travels as a message key** (`UserMessage`, `LocalizedError`) and becomes text where it is shown, so it follows a language change. Text from a library or a server is shown to English readers only; Polish readers get our own general message.
7. **The formatting toolbar is translated from outside.** Its labels are mapped by their English text. The link bar's texts can't be reached that way, so `patches/@10play__tentap-editor@1.1.0.patch` makes them theme options.
8. **ESLint rejects literal text** in JSX, text props, screen options and `Alert.alert` in `apps/mobile`.

## Consequences

- **Positive**: a Polish phone gets Polish from the first frame, with no setting to find.
- **Positive**: emails match the app after a choice made on the phone, also one made offline.
- **Positive**: the macOS app (#1036) can use the `native.*` texts and the shared helpers.
- **Negative**: one more native module and one more patched dependency. A TenTap update needs the patch re-applied. A test reads TenTap's source and fails on a label we don't translate.
- **Negative**: a Polish reader loses the detail of an unexpected error. It is still in the log.
- **Negative**: the system changes the permission prompt's language only with the device's or the per-app setting. A choice made inside the app doesn't affect it.
- **Neutral**: two people sharing a device share its language choice. Each account's saved language stays its own.
- **Neutral**: a language chosen on the web doesn't change the app, and the other way round. Only emails follow the last choice.

## Alternatives Considered

- **Follow the account's language in the app.** One choice everywhere, but the app would change language after start-up, once the account answered, and a shared account would fight over it.
- **Only the system's per-app setting, with no setting of ours.** Android 12 and older don't have one, and few people know it exists.
- **AsyncStorage or WatermelonDB for the choice.** Both answer after the first frame. The database is also cleared at sign-out.
- **Sending the choice when it is made and retrying in memory.** A choice made offline would be lost when the app closes.
- **One catalogue for all platforms.** Simpler to look up, but every Polish web page would carry about 100 texts only the apps show.
- **i18next with react-i18next.** Rejected in ADR-0125 for the web. The shared translator already does what the apps need.
