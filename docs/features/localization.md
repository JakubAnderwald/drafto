# Localization

Drafto's texts exist in English and Polish. The decisions and their trade-offs are in [ADR-0125](../adr/0125-shared-i18n-catalogue.md) (the catalogue), [ADR-0127](../adr/0127-polish-public-urls-and-saved-language.md) (public pages, saved language) , [ADR-0130](../adr/0130-native-app-language-choice.md) (iOS and Android) and [ADR-0131](../adr/0131-macos-app-language.md) (macOS).

## Status

| Part                                                   | Polish                    |
| ------------------------------------------------------ | ------------------------- |
| Web: every page a visitor or user sees                 | On                        |
| Emails to users (sign-up, password, active account)    | On, see [Emails](#emails) |
| iOS and Android                                        | On                        |
| macOS                                                  | On                        |
| Admin, design-system showcase, API and MCP responses   | English on purpose        |
| The account-deleted email (`scripts/delete-users.mjs`) | English on purpose        |

## Where it lives

| What                                                   | Where                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Texts, by area                                         | `packages/shared/src/i18n/messages/{en,pl}/*.ts`                                       |
| Translator, plural rules, locale matching              | `packages/shared/src/i18n/{translator,plural,locale}.ts`                               |
| Texts only the apps show, `native.*`                   | `messages/{en,pl}/native.ts`, loaded by `src/i18n/native.ts`                           |
| Addresses of the public pages in each language         | `packages/shared/src/i18n/public-pages.ts`                                             |
| Language of a request, and the cookie                  | `apps/web/src/lib/i18n/config.ts`                                                      |
| Public pages with an address per language              | `apps/web/src/lib/i18n/public-pages.ts`                                                |
| Their titles, canonicals, `hreflang` and link previews | `apps/web/src/lib/i18n/public-page-metadata.ts`                                        |
| Redirect to Polish, and the Polish addresses           | `apps/web/src/lib/supabase/middleware.ts`                                              |
| Privacy, support and account-deletion texts            | `*-en.tsx` and `*-pl.tsx` next to each `page.tsx`                                      |
| Server components and `generateMetadata`               | `apps/web/src/lib/i18n/server.ts` (`getTranslator()`, `getLocale()`)                   |
| Client components                                      | `apps/web/src/hooks/use-translation.ts`                                                |
| A text with elements inside it                         | `apps/web/src/components/i18n/message.tsx`                                             |
| API errors shown to a user                             | `apps/web/src/lib/i18n/api-error-copy.ts`                                              |
| The Language setting (signed in)                       | `apps/web/src/components/settings/language-section.tsx`                                |
| The flag switcher (signed out)                         | `apps/web/src/components/i18n/language-switcher.tsx`                                   |
| The language saved on the account                      | `packages/shared/src/i18n/saved-language.ts`, `apps/web/src/lib/i18n/save-language.ts` |
| iOS, Android and macOS                                 | see [How the apps pick a language](#how-the-apps-pick-a-language)                      |

## How the web picks a language

1. The address, for the Polish public pages (`/pl/…`): Polish for everyone.
2. The `drafto_lang` cookie (`en` or `pl`), set by the Language setting or the switcher.
3. The browser's `Accept-Language`, by its q-weights.
4. English.

The server resolves it once per request and passes it to `LanguageProvider`. Client code never reads `navigator.language`, because a different answer there would break hydration. `global-error.tsx` is the exception: it replaces the root layout, so it has no provider and reads the cookie itself.

### Public pages

| Page             | English           | Polish                     |
| ---------------- | ----------------- | -------------------------- |
| Landing          | `/`               | `/pl`                      |
| Sign up          | `/signup`         | `/pl/rejestracja`          |
| Privacy policy   | `/privacy`        | `/pl/polityka-prywatnosci` |
| Support          | `/support`        | `/pl/pomoc`                |
| Account deletion | `/account/delete` | `/pl/usun-konto`           |

- A visitor whose language (steps 2 to 4) is Polish gets a 307 from the English address to the Polish one. There is no redirect the other way.
- Every other page has one address and follows the visitor's language.
- Link to a public page with `publicPath(page, locale)`. From a public page, link to a page with one address with `<SingleAddressLink>`, which loads the document anew when the page is Polish. In-app navigation doesn't render the root layout again, so the language would stay.

The decision is in [ADR-0127](../adr/0127-polish-public-urls-and-saved-language.md).

## How the apps pick a language

1. The app's own Language setting, stored on the device (`src/lib/language-preference.ts`). On iOS and Android it is under Appearance in Settings; on macOS it is in the App menu (⋯ in the sidebar).
2. The device's languages, or the app's own from the system settings: the first one Drafto has.
3. English.

`apps/mobile` and `apps/desktop` have the same files for this, with the same names. They differ only in where the choice is stored (SecureStore, or the Mac's user defaults) and in what each system shows.

`LanguageProvider` (`src/providers/language-provider.tsx`) wraps the app. The choice is read synchronously, so the first frame is already in the right language. `useTranslation()` returns the translator: use its `t`, or pass it whole to the shared copy helpers. `<Message>` puts an element inside a text.

- **Saving on the account:** `packages/shared/src/i18n/account-language.ts`, which each app's `src/lib/save-language.ts` connects to its storage and Supabase client, marks a choice as pending and sends it at once, or at the next launch, sign-in or connection. An account without a language gets the app's.
- **Errors** travel as a `UserMessage` (a key) or a `LocalizedError` and become text where they are shown (`packages/shared/src/i18n/user-message.ts`). Text from a library or a server is shown in English only; Polish readers get our general message.
- **The editor's toolbar:** `toolbarLabel` in `packages/shared/src/i18n/toolbar-labels.ts` translates TenTap's labels. The link bar's texts come from the editor theme, through a patch in `patches/`. An empty note's placeholder comes from an injected stylesheet, `buildPlaceholderCss` in `packages/shared/src/editor/placeholder-css.ts`.

On iOS and Android:

- **What the system shows:** the photo permission text is in `app.config.ts` (English) and `locales/pl.json`. `supportedLocales` declares both languages for the per-app language setting. A change to either needs a new native build.
- **Store listings:** `apps/mobile/store/metadata/{en-US,pl-PL}.json`, and `apps/desktop/store/metadata/` for the Mac. The release train saves them to the stores ([dark-factory.md → Store texts](./dark-factory.md#store-texts)). A test checks the stores' length limits.

On macOS:

- **The menu bar:** `DraftoMenuManager.mm` holds no texts. `src/lib/native/menu-titles.ts` sends it a title for each item (`native.menu.*`, worded as in Apple's own Polish apps), and a language change renames the items in place. To add an item, use `itemWithTitleKey:` with a new key and add the key to that file and to the catalogue. A test compares the two.
- **What the system shows:** `CFBundleLocalizations` in `Info.plist` declares both languages. The items macOS adds to the menus itself, the file picker and the About panel follow the Mac's language, not the choice made in the app.
- **Starting the app in English**, for a script that looks for English labels: `open_drafto_in_english` in `e2e/lib/app-language.sh`.

## Emails

The language of an account's emails is in its Supabase user metadata, `drafto_lang`. It is saved:

- at email sign-up, with the form's language
- at the first Google or Apple sign-in (`/auth/callback`), when none is saved
- when a signed-in user changes the Language setting or uses the switcher
- by the iOS, Android and macOS apps, at email sign-up, on a choice, and for an account that has none

The Supabase templates (`supabase/templates/*.html`, subjects in `supabase/config.toml`) hold both languages and must be [applied by hand](../../apps/web/src/lib/email/SUPABASE_TEMPLATES.md). `accountActiveEmail` reads the same key. An account without it gets English.

## Adding or changing a text

1. Add the key to the area file in `messages/en/` and to the same file in `messages/pl/`. `pnpm typecheck` fails until both have it.
2. Show it: `const { t } = useTranslation()` in a client component, `const { t } = await getTranslator()` on the server.
3. Placeholders are `{name}`: `t("auth.passwordTooShort", { min: 6 })`.
4. A count needs a plural message: `one` and `other` in English; `one`, `few`, `many` and `other` in Polish. The parameter is always `count`.
5. Never join translated pieces into a sentence, because word order differs. Use one message with placeholders, or `<Message id values>` when a link or bold text sits inside it.
6. Pass the translator to shared copy helpers: `describeAuthError(error, i18n)`, `formatRelativeTime(value, { i18n })`, `formatMegabytes(bytes, i18n.locale)`.

A text only the apps show goes in `native.ts` under `native.*`. Reuse a shared key when the web already has the same text.

ESLint rejects literal text in JSX and in text props (`aria-label`, `title`, `placeholder`, …) in `apps/web/src`, `apps/mobile` and `apps/desktop`. In the two apps it also checks option lists and `Alert.alert`, and in `apps/mobile` screen options. The web's admin and design-system pages and the per-language document files are exempt.

**The long documents** (privacy, support, account deletion) are one file per language. Change both. `legal-documents-parity.test.tsx` fails when their headings, paragraphs, lists, links or numbers differ.

## What is never translated

- **Stored values.** A note without a title is stored as `Untitled` and displayed as "Bez tytułu". The default notebook is stored as `Notes`. Names and titles users wrote stay as they are. Search matches the stored title, and adds the untitled notes when the query is part of "Bez tytułu" (`queryMatchesUntitled`, see [search](./search.md)).
- **The confirmation word** `DELETE` when deleting an account.
- **API and MCP responses**, and the messages that live tests or Sentry filters match on.

## Polish style

Informal, second person, gender-neutral. Quotes are „…”, and decimals use a comma.

| English    | Polish         | English  | Polish      |
| ---------- | -------------- | -------- | ----------- |
| note       | notatka        | sign in  | zaloguj się |
| notebook   | notatnik       | settings | ustawienia  |
| trash      | kosz           | storage  | miejsce     |
| attachment | załącznik      | search   | szukaj      |
| sync       | synchronizacja | API key  | klucz API   |

## Tests

- `packages/shared/__tests__/i18n/`: plural forms, locale matching, catalogue completeness, the shared copy in Polish.
- `apps/web/__tests__/unit/i18n/` and `__tests__/integration/polish-web.test.tsx`: the main components in Polish.
- `apps/{mobile,desktop}/__tests__/providers/language-provider.test.tsx`, `lib/save-language.test.ts`: which language the app uses, and what reaches the account. The screens' own tests have a Polish part. `setDeviceLanguages("pl-PL")` (mobile) and `setMacLanguages("pl-PL")` (desktop) from `helpers/test-utils` switch the device.
- `apps/desktop/__tests__/lib/menu-titles.test.ts`: every item of the macOS menu bar has a title in the catalogue.
- `apps/mobile/e2e/13-polish.yaml`: picks Polish in Settings, checks the tabs, restarts, and goes back.
- `apps/web/__tests__/unit/middleware.test.ts`: who is redirected, and what each Polish address renders.
- `apps/web/__tests__/integration/legal-documents-parity.test.tsx`: both versions of each document.
- `apps/web/__tests__/unit/supabase-auth-emails.test.ts`: the Supabase templates and subjects in both languages.
- `apps/web/e2e/polish.spec.ts`: a Polish browser gets Polish, the switcher both ways, server-rendered Polish, no hydration errors.
