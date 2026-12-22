# Localization

Drafto's texts exist in English and Polish. The decision and its trade-offs are in [ADR-0125](../adr/0125-shared-i18n-catalogue.md).

## Status

| Part                                                    | Polish                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------------------- |
| Web: auth pages, signed-in app, settings                | Translated, **switched off** for visitors (`POLISH_ENABLED` is `false`) |
| Web: landing, privacy, support, account deletion, email | English only (#1034, which also turns Polish on)                        |
| iOS and Android                                         | English only (#1035)                                                    |
| macOS                                                   | English only (#1036)                                                    |
| Admin, design-system showcase, API and MCP responses    | English on purpose                                                      |

To see Polish on the web now, set the cookie in the browser console and reload:

```js
document.cookie = "drafto_lang=pl; path=/";
```

## Where it lives

| What                                                | Where                                                    |
| --------------------------------------------------- | -------------------------------------------------------- |
| Texts, by area                                      | `packages/shared/src/i18n/messages/{en,pl}/*.ts`         |
| Translator, plural rules, locale matching           | `packages/shared/src/i18n/{translator,plural,locale}.ts` |
| Language of a request, the cookie, `POLISH_ENABLED` | `apps/web/src/lib/i18n/config.ts`                        |
| Server components and `generateMetadata`            | `apps/web/src/lib/i18n/server.ts` (`getTranslator()`)    |
| Client components                                   | `apps/web/src/hooks/use-translation.ts`                  |
| A text with elements inside it                      | `apps/web/src/components/i18n/message.tsx`               |
| API errors shown to a user                          | `apps/web/src/lib/i18n/api-error-copy.ts`                |
| The Language setting                                | `apps/web/src/components/settings/language-section.tsx`  |

## How the web picks a language

1. The `drafto_lang` cookie (`en` or `pl`), set by the Language setting.
2. The browser's `Accept-Language`, by its q-weights. Ignored while `POLISH_ENABLED` is `false`.
3. English.

The server resolves it once per request and passes it to `LanguageProvider`. Client code never reads `navigator.language`, because a different answer there would break hydration. `global-error.tsx` is the exception: it replaces the root layout, so it has no provider and reads the cookie itself.

## Adding or changing a text

1. Add the key to the area file in `messages/en/` and to the same file in `messages/pl/`. `pnpm typecheck` fails until both have it.
2. Show it: `const { t } = useTranslation()` in a client component, `const { t } = await getTranslator()` on the server.
3. Placeholders are `{name}`: `t("auth.passwordTooShort", { min: 6 })`.
4. A count needs a plural message: `one` and `other` in English; `one`, `few`, `many` and `other` in Polish. The parameter is always `count`.
5. Never join translated pieces into a sentence, because word order differs. Use one message with placeholders, or `<Message id values>` when a link or bold text sits inside it.
6. Pass the translator to shared copy helpers: `describeAuthError(error, i18n)`, `formatRelativeTime(value, { i18n })`, `formatMegabytes(bytes, i18n.locale)`.

ESLint rejects literal text in JSX and in text props (`aria-label`, `title`, `placeholder`, …) in `apps/web/src`. The English-only pages in the table above are exempt.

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
- `apps/web/e2e/polish.spec.ts`: server-rendered Polish, no hydration errors, and English for a Polish browser while Polish is off.
