# 0125 — One Shared, Typed Message Catalogue for English and Polish

- **Status**: Accepted (point 9 superseded by [0127](./0127-polish-public-urls-and-saved-language.md): Polish is on)
- **Date**: 2026-12-22
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

Drafto is being translated to Polish on the web, iOS, Android and macOS (#1031). Every user-facing text was an English literal in a component or in `packages/shared`. The platforms already share a lot of copy (auth errors, sign-out and account-deletion warnings, quota messages, relative times), and that copy has to read the same everywhere in both languages.

What shapes the choice:

- Polish has four plural forms (`one`, `few`, `many`, `other`). The Hermes documentation doesn't list `Intl.PluralRules` or `Intl.RelativeTimeFormat`, so the mobile and macOS apps can't rely on them.
- Many tests look elements up by their English text. English output has to stay the same.
- The web app renders on the server. The language has to be known there, or the page would flash English and fail hydration.
- A missing translation should fail a check, not reach a user.

## Decision

**Our own small core in `packages/shared/src/i18n/`, with no library.**

1. **One catalogue, split by area.** `messages/en/*.ts` is the source. `messages/pl/*.ts` is typed `TranslationOf<typeof source>`, so a missing key or plural form fails `pnpm typecheck`. A unit test checks what types can't: the same `{placeholders}` in both languages, and no empty text.
2. **A `Translator`** has `locale`, `t(key, params)` and `template(key)`. Parameters are typed from the English text. Plural rules for the two languages are written out in `plural.ts`.
3. **Shared copy helpers take an optional `Translator`, defaulting to English.** `describeAuthError(error, i18n)` and the others give every platform the same text. Code that passes nothing gets the English it always showed.
4. **The Polish messages have their own entry point**, `@drafto/shared/i18n/messages/pl/index`. The barrel doesn't export them, so a client bundle holds them only if it asks to.
5. **On the web, the server decides the language.** The `drafto_lang` cookie wins, then `Accept-Language`. The root layout sets `<html lang>` and passes the Polish messages to `LanguageProvider` as props. Components read them with `useTranslation()`, which falls back to English without a provider.
6. **The API and MCP answer in English.** `describeApiError` translates the few API texts a user can meet, and otherwise says what failed.
7. **Stored values are never translated.** A note without a title is stored as `Untitled` and only displayed as "Bez tytułu", because sync, search and the other platforms compare the stored value.
8. **An ESLint rule** rejects literal text in JSX and in text props of `apps/web`.
9. **`POLISH_ENABLED` is off** until the public pages and emails are translated (#1034). Until then `Accept-Language` is ignored and the Language setting is hidden. A hand-set cookie shows Polish for testing.

## Consequences

- **Positive**: one place for every text, a compile error for a missing translation, no new dependency, and the same core for React Native.
- **Positive**: English visitors don't download the Polish catalogue. The only Polish in the client bundle is the eleven texts in `errors.ts`, because `global-error.tsx` replaces the layout and carries both languages (about 2 KB).
- **Negative**: a Polish page carries the whole Polish catalogue in its HTML, on every full page load.
- **Negative**: a new text needs both languages in the same PR.
- **Negative**: a third language means writing its plural rules by hand.
- **Neutral**: Polish readers see a general message where English readers see Supabase's or the API's own wording.

## Alternatives Considered

- **`next-intl`**: good for Next.js, but it doesn't cover React Native, so the shared copy would need a second system.
- **`i18next` with `react-i18next`**: works on every platform, but adds a dependency to three apps, needs a plural-rules polyfill where `Intl.PluralRules` is missing, and is stringly typed without extra setup.
- **Lingui or FormatJS**: message extraction and ICU syntax are more than two languages and a few hundred texts need.
- **A catalogue per app**: simpler to start, but the shared copy would be translated up to three times and drift.
- **Reading `navigator.language` in the browser**: the server would render English first, so Polish readers would see a flash and React a hydration mismatch.
