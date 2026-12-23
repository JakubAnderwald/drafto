# 0127 — Polish Public Pages Have Their Own URLs, and the Account Remembers Its Language

- **Status**: Accepted
- **Date**: 2026-12-23
- **Authors**: Jakub Anderwald (with Claude Code)

## Context

[ADR-0125](./0125-shared-i18n-catalogue.md) translated the signed-in web app and kept Polish switched off until the public pages and emails were translated too (#1034). Turning it on raises questions the app itself doesn't have:

- Search engines index one language per URL. A page that changes with `Accept-Language` is indexed in English only, because Googlebot sends no such header.
- A Polish visitor should get Polish without looking for it.
- The public pages are linked from the App Store and Google Play. Their English addresses can't change.
- Supabase renders the auth emails. It knows the user's metadata, not their browser.
- A visitor may want the other language. Signed-out pages had no way to change it.

## Decision

1. **Each indexed public page has one address per language**, with Polish slugs: `/pl`, `/pl/rejestracja`, `/pl/polityka-prywatnosci`, `/pl/pomoc`, `/pl/usun-konto`. `PUBLIC_PAGES` (`apps/web/src/lib/i18n/public-pages.ts`) is the only list. Middleware, links, canonicals, `hreflang` and the sitemap read it.
2. **Middleware rewrites a Polish address to the existing route** and names the language in the `x-drafto-locale` request header. A client's own copy of the header is dropped. There is no second route tree.
3. **An English public address redirects a visitor who prefers Polish** to the Polish one: the `drafto_lang` cookie first, then `Accept-Language`. It is a 307, for GET and HEAD only, with `private, no-store` and `Vary: Accept-Language, Cookie`. A request without `Accept-Language` gets English. Signed-in `/` stays the app.
4. **A Polish address never redirects.** It is Polish for everyone, so a shared link and a crawler get what the URL says. `x-default` is English.
5. **Every other page keeps one address** and follows the visitor's language: `/login`, the other auth pages and the app.
6. **A switcher on every signed-out page** shows the other language's flag and name. On a public page it is a link to the other address. Elsewhere it refreshes in place, so a half-filled form stays. Signed-in users have the Language setting.
7. **The account remembers its language** in Supabase user metadata, under `drafto_lang`. It is saved at email sign-up, at the first OAuth sign-in, and on every later choice while signed in. The key isn't `locale`, because Supabase merges the provider's claims into the same metadata at every OAuth sign-in, and Google can send a `locale`.
8. **One Supabase template per email holds both languages**, chosen by `{{ if eq (printf "%v" .Data.drafto_lang) "pl" }}`. The subjects do the same. `printf` keeps a missing or odd value from failing the email.
9. **The long documents are one file per language** next to the page (`policy-en.tsx`, `policy-pl.tsx`), not catalogue entries, because the whole Polish catalogue is sent with every Polish page. A test compares the structure, links and numbers of the two versions.
10. **`POLISH_ENABLED` is removed.**

## Consequences

- **Positive**: Polish visitors get Polish pages at once, and Polish pages can appear in search.
- **Positive**: the English addresses, their canonicals and what crawlers see at them are unchanged.
- **Positive**: a new public page or slug is one entry in `PUBLIC_PAGES`.
- **Negative**: a Polish visitor's first request to an English address costs one extra round trip.
- **Negative**: every change to the privacy policy, support or deletion page is written twice.
- **Negative**: the Supabase templates are applied by hand to both hosted projects. Until that is done, auth emails stay English.
- **Negative**: moving between a Polish public page and a page with one address is a full page load, because the root layout, which holds the language, isn't rendered again on in-app navigation.
- **Neutral**: accounts made before this get English emails until they change the language or sign in through Google or Apple again. Accounts made in the native apps do too, until those apps save the language (#1035, #1036).

## Alternatives Considered

- **The same URL in two languages.** No redirects or slugs, but search engines would never see the Polish text.
- **`/pl/privacy` with English slugs.** One pattern for every page, but a Polish address reads better in search results and is the usual practice on Polish sites.
- **A second route tree (`app/pl/…`) or an `app/[locale]` segment.** The first duplicates five routes. The second moves every page of the app to serve five of them.
- **Suggesting Polish in a banner instead of redirecting.** Safer for search engines that crawl with a language header, but Polish visitors would still land on English first. Redirecting only from the English address, and never back, keeps both versions reachable.
- **A `profiles.locale` column.** Queryable, but the Supabase templates can read only the user's metadata, and it would need a migration.
- **Switching by flag alone.** A flag names a country, not a language, so the language's own name stands next to it.
