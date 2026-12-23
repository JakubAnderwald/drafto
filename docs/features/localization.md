# Localization

Drafto's texts exist in English and Polish. The decision and its trade-offs are in [ADR-0125](../adr/0125-shared-i18n-catalogue.md).

## Status

| Part                                                   | Polish                    |
| ------------------------------------------------------ | ------------------------- |
| Web: every page a visitor or user sees                 | On                        |
| Emails to users (sign-up, password, active account)    | On, see [Emails](#emails) |
| iOS and Android                                        | English only (#1035)      |
| macOS                                                  | English only (#1036)      |
| Admin, design-system showcase, API and MCP responses   | English on purpose        |
| The account-deleted email (`scripts/delete-users.mjs`) | English on purpose        |

## Where it lives

| What                                                   | Where                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| Texts, by area                                         | `packages/shared/src/i18n/messages/{en,pl}/*.ts`                     |
| Translator, plural rules, locale matching              | `packages/shared/src/i18n/{translator,plural,locale}.ts`             |
| Language of a request, and the cookie                  | `apps/web/src/lib/i18n/config.ts`                                    |
| Public pages with an address per language              | `apps/web/src/lib/i18n/public-pages.ts`                              |
| Their titles, canonicals, `hreflang` and link previews | `apps/web/src/lib/i18n/public-page-metadata.ts`                      |
| Redirect to Polish, and the Polish addresses           | `apps/web/src/lib/supabase/middleware.ts`                            |
| Privacy, support and account-deletion texts            | `*-en.tsx` and `*-pl.tsx` next to each `page.tsx`                    |
| Server components and `generateMetadata`               | `apps/web/src/lib/i18n/server.ts` (`getTranslator()`, `getLocale()`) |
| Client components                                      | `apps/web/src/hooks/use-translation.ts`                              |
| A text with elements inside it                         | `apps/web/src/components/i18n/message.tsx`                           |
| API errors shown to a user                             | `apps/web/src/lib/i18n/api-error-copy.ts`                            |
| The Language setting (signed in)                       | `apps/web/src/components/settings/language-section.tsx`              |
| The flag switcher (signed out)                         | `apps/web/src/components/i18n/language-switcher.tsx`                 |
| The language saved on the account                      | `apps/web/src/lib/i18n/{saved-language,save-language}.ts`            |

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

The decision is in [ADR-0126](../adr/0126-polish-public-urls-and-saved-language.md).

### Emails

The language of an account's emails is in its Supabase user metadata, `drafto_lang`. It is saved:

- at email sign-up, with the form's language
- at the first Google or Apple sign-in (`/auth/callback`), when none is saved
- when a signed-in user changes the Language setting or uses the switcher

The Supabase templates (`supabase/templates/*.html`, subjects in `supabase/config.toml`) hold both languages and must be [applied by hand](../../apps/web/src/lib/email/SUPABASE_TEMPLATES.md). `accountActiveEmail` reads the same key. An account without it gets English.

## Adding or changing a text

1. Add the key to the area file in `messages/en/` and to the same file in `messages/pl/`. `pnpm typecheck` fails until both have it.
2. Show it: `const { t } = useTranslation()` in a client component, `const { t } = await getTranslator()` on the server.
3. Placeholders are `{name}`: `t("auth.passwordTooShort", { min: 6 })`.
4. A count needs a plural message: `one` and `other` in English; `one`, `few`, `many` and `other` in Polish. The parameter is always `count`.
5. Never join translated pieces into a sentence, because word order differs. Use one message with placeholders, or `<Message id values>` when a link or bold text sits inside it.
6. Pass the translator to shared copy helpers: `describeAuthError(error, i18n)`, `formatRelativeTime(value, { i18n })`, `formatMegabytes(bytes, i18n.locale)`.

ESLint rejects literal text in JSX and in text props (`aria-label`, `title`, `placeholder`, …) in `apps/web/src`. The admin and design-system pages and the per-language document files are exempt.

**The long documents** (privacy, support, account deletion) are one file per language. Change both. `legal-documents-parity.test.tsx` fails when their headings, paragraphs, lists, links or numbers differ.

## What is never translated

- **Stored values.** A note without a title is stored as `Untitled` and displayed as "Bez tytułu". The default notebook is stored as `Notes`. Names and titles users wrote stay as they are.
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
- `apps/web/__tests__/unit/middleware.test.ts`: who is redirected, and what each Polish address renders.
- `apps/web/__tests__/integration/legal-documents-parity.test.tsx`: both versions of each document.
- `apps/web/__tests__/unit/supabase-auth-emails.test.ts`: the Supabase templates and subjects in both languages.
- `apps/web/e2e/polish.spec.ts`: a Polish browser gets Polish, the switcher both ways, server-rendered Polish, no hydration errors.
