# SEO and indexing

**Status:** shipped **Updated:** 2026-12-23

## What it is

How drafto.eu presents itself to search engines and app-link verifiers:

- the canonical host
- the public landing page at `/` for signed-out visitors
- per-page canonical and robots tags
- `robots.txt` and `sitemap.xml`
- the `www` and `http` redirects
- the `.well-known` association files behind iOS Universal Links and Android App Links

The property is verified in Google Search Console as the domain property `drafto.eu`.

## Current state

- **Canonical host:** `https://drafto.eu`, the apex.
  - The root layout sets `metadataBase` from `SITE_URL`, so every relative `alternates.canonical` becomes an absolute apex URL.
  - This holds on localhost and Vercel previews too.
- **Redirects:**
  - `http://` returns a 308 to `https://`. Vercel enforces this.
  - `www.drafto.eu` returns a 308 to `drafto.eu`. This is a redirect domain in the Vercel project's domain settings, not code. GoDaddy has `www` as a CNAME into Vercel.
    - Because of that redirect, `www` must stay out of the apps' App Link / Universal Link hosts. Neither verifier follows redirects to `/.well-known/*` ([ADR-0074](../adr/0074-app-links-verify-on-apex-only.md)).
- **Landing page at `/`** ([ADR-0050](../adr/0050-public-landing-page-via-middleware-rewrite.md)):
  - Signed-out `/` is rewritten (200, the URL stays `/`) to `src/app/welcome/page.tsx`: what Drafto is, its features, Sign up / Log in, and links to the privacy policy and support page. Like every page, it renders per request, because the root layout reads the CSP nonce ([ADR-0069](../adr/0069-web-nonce-csp-and-security-headers.md)). The rewrite forwards the request headers, so the nonce reaches the page.
  - Signed-in `/` is the app, as before. The branch is in `updateSession` (`src/lib/supabase/middleware.ts`).
  - A direct request for `/welcome` gets a 308 to `/`, so the page has one public URL. It declares `/` as its canonical.
  - Until 2026-10-17, signed-out `/` was a 307 to `/login`. Google then indexed the login form under `/` and overrode `/login`'s self-canonical ("Duplicate, Google chose different canonical than user").
- **Indexed pages:**
  - `/`, `/signup`, `/privacy`, `/support` and `/account/delete`, and their Polish versions `/pl`, `/pl/rejestracja`, `/pl/polityka-prywatnosci`, `/pl/pomoc` and `/pl/usun-konto`. Each declares itself canonical. For `/` and `/pl`, the declaration is on the landing page.
  - They come from `PUBLIC_PAGES`. `INDEXED_PATHS` is derived from it and feeds the sitemap.
- **Languages** ([ADR-0127](../adr/0127-polish-public-urls-and-saved-language.md)):
  - Both versions of a page name each other with `hreflang` (`en`, `pl`, and `x-default`, which is English), in the page and in the sitemap.
  - Each page has Open Graph tags in its own language.
  - A visitor who prefers Polish gets a 307 from an English address to the Polish one. Googlebot sends no `Accept-Language`, so it gets both versions directly. Never redirect a Polish address.
- **Not indexed:**
  - `/login` ([ADR-0059](../adr/0059-keep-login-page-out-of-search-index.md)). It inherits `noindex, follow` from the `(auth)` group, declares no canonical, and is not in the sitemap. Even after the landing page went live, Google kept choosing `/` as its canonical. Searches for Drafto land on `/`, which links to Log in.
  - Every other page in the `(auth)` route group (forgot/reset password, waiting for approval, the desktop hand-off) inherits `noindex, follow` from the group layout.
  - The app itself sits behind the session redirect.
- **`robots.txt`:** allows everything except `/api/` and points at the sitemap.
- **Files middleware skips:**
  - `/robots.txt`, `/sitemap.xml`, `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` bypass the session middleware, along with `/api/health`, `/api/mcp`, the MCP OAuth probe paths and static assets.
  - Crawlers and the Apple and Google app-link verifiers come signed out and do not follow a 307 to `/login`.
  - `/robots.txt`, `/sitemap.xml` and the two app-link association files are also in `PUBLIC_ROUTES` as a backstop.
  - The OAuth discovery paths MCP clients probe (`/.well-known/oauth-*`, `/.well-known/openid-configuration`) have no file behind them, so they get a 404, rendered per request since [ADR-0069](../adr/0069-web-nonce-csp-and-security-headers.md). They are not in `PUBLIC_ROUTES`.
  - Any other `/.well-known/*` path still runs the middleware. A route added under one of the OAuth paths would get no session and must authenticate itself.
  - Signed-out visitors and crawlers on any other path still run the middleware, but without a Supabase cookie it skips the session lookup.

### Expected Search Console state

| Report                                             | URLs                                                              | Meaning                                                                                                                                                                                   |
| -------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexed                                            | The `INDEXED_PATHS` pages, `https://drafto.eu/` included          | Correct                                                                                                                                                                                   |
| Page with redirect (Strona zawiera przekierowanie) | `http://drafto.eu/`, `https://www.drafto.eu/`, `/welcome`         | Correct. These are permanent 308 redirects (protocol, host, and the landing page's own route), so the URLs are never indexed. Don't start "Validate fix" on this group: it can only fail. |
| Excluded by noindex                                | `/login`, `/forgot-password` and the other `(auth)` utility pages | Correct                                                                                                                                                                                   |

- A new "Duplicate without user-selected canonical" entry means a public page is missing its `alternates.canonical`.
- "Duplicate, Google chose different canonical than user" on `/login`:
  - It first appeared in the 307 era, before 2026-10-17. It survived the landing page: on 2026-10-17 Google crawled `/` and `/login` in the same second, indexed `/` as the landing page, and still chose `/` as the canonical for `/login`. The fix validation failed on 2026-10-20.
  - Since 2026-10-26 `/login` is noindex ([ADR-0059](../adr/0059-keep-login-page-out-of-search-index.md)), so once Google recrawls it, it moves to "Excluded by noindex" and the duplicate group empties.
  - After that recrawl, inspect `https://drafto.eu/` and confirm it is still "URL is on Google". Google had clustered `/login` with `/`. It normally drops only the noindex URL, but a noindex on a cluster member is a mixed signal.
  - If the group shows a different page, check that signed-out `/` still answers 200 with `<link rel="canonical" href="https://drafto.eu"/>` (Next.js drops the trailing slash on the root URL; it is the same URL). Also check that the flagged page's content differs clearly from `/`.
- **Sitemap "Couldn't fetch":** the sitemap submitted on 2026-10-17 was still unread on 2026-10-26, although it answers 200 with `application/xml`. `/privacy`, `/support` and `/account/delete` were in no Page indexing report at all, so Google had not picked them up yet, although the landing page links the first two. A sitemap Google can read is the cheapest way to surface them. Remove it under **Sitemaps** and submit `https://drafto.eu/sitemap.xml` again.

## Code paths

| Concern                            | Path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical origin, indexed pages    | `apps/web/src/lib/site.ts` → `SITE_URL`, `INDEXED_PATHS`; the pages and their addresses are `PUBLIC_PAGES` in `apps/web/src/lib/i18n/public-pages.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Landing page                       | `apps/web/src/app/welcome/page.tsx`, `apps/web/src/components/landing/`, `apps/web/src/components/legal/legal-links.tsx`, `.brand-backdrop`/`.brand-wordmark`/`.theme-*-only` in `globals.css`, `apps/web/src/lib/auth/enter-app.ts`. The store badges are `store-badges.tsx`, with the store URLs and the `GOOGLE_PLAY_PUBLIC` flag in `apps/web/src/lib/store-links.ts` and the official artwork in `apps/web/public/badges/`. The flag is `true` while the Android app is public on Play; setting it to `false` hides the Google Play badge, and `e2e/landing.spec.ts` then needs updating. The rewrite and the `/welcome` redirect live in `updateSession` (`apps/web/src/lib/supabase/middleware.ts`). |
| `metadataBase`                     | `apps/web/src/app/layout.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `robots.txt`, `sitemap.xml`        | `apps/web/src/app/robots.ts`, `apps/web/src/app/sitemap.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Auth group noindex default         | `apps/web/src/app/(auth)/layout.tsx`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Login / sign-up metadata           | `apps/web/src/app/(auth)/{login,signup}/layout.tsx`. The pages are client components and can't export `metadata`. Login sets only its title; sign-up also opts back into indexing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Canonicals, `hreflang`, Open Graph | `publicPageMetadata()` in `apps/web/src/lib/i18n/public-page-metadata.ts`, called by each public page's `generateMetadata`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Middleware skip list               | `apps/web/src/middleware.ts` → `config.matcher`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| App-link association files         | `apps/web/public/.well-known/`; the AASA `Content-Type` header is set in `apps/web/next.config.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Tests                              | `__tests__/unit/robots-and-sitemap.test.ts`, `__tests__/unit/middleware-matcher.test.ts`, `__tests__/unit/middleware.test.ts`, `__tests__/unit/landing-page.test.tsx`, `__tests__/unit/store-badges.test.tsx`, `__tests__/integration/seo-metadata.test.tsx`, `e2e/seo.spec.ts`, `e2e/landing.spec.ts` (all under `apps/web/`)                                                                                                                                                                                                                                                                                                                                                                              |

## Related ADRs

- [ADR-0050](../adr/0050-public-landing-page-via-middleware-rewrite.md): signed-out `/` serves a public landing page through a middleware rewrite.
- [ADR-0059](../adr/0059-keep-login-page-out-of-search-index.md): `/login` is noindex and out of the sitemap.
- [ADR-0127](../adr/0127-polish-public-urls-and-saved-language.md): the Polish addresses, and who is redirected to them.

## Cross-platform notes

Web only. The native apps depend on it in one way: `apps/mobile/app.config.ts` claims `applinks:drafto.eu` (iOS) and an auto-verified `https://drafto.eu` intent filter (Android). Both verify only if the association file in `/.well-known/` answers 200 to a signed-out request.

## Modifying safely

- **New public page that should be indexed:**
  1. Add it to `PUBLIC_PAGES` with an address in each language. That puts both in the sitemap and serves the Polish one.
  2. Return `publicPageMetadata(…)` from its `generateMetadata`. For a client page, put that in a sibling `layout.tsx`. `seo-metadata.test.tsx` fails until every page has it.
  3. Add its English address to `PUBLIC_ROUTES` ([privacy-policy.md → Modifying safely](./privacy-policy.md#modifying-safely)).
- **New page in the `(auth)` group:** it is noindex unless its own metadata sets `robots: { index: true, follow: true }`.
- **`/login`:** don't give it a canonical or opt it back into indexing ([ADR-0059](../adr/0059-keep-login-page-out-of-search-index.md)). If it must be indexed again, it first needs enough content of its own to stand apart from `/`.
- **New static file that crawlers or verifiers fetch signed out:**
  - Skip it in `config.matcher`, anchored with `$`, and add a case to `middleware-matcher.test.ts`.
  - Also add it to `PUBLIC_ROUTES` and `middleware.test.ts` as a backstop.
  - Relying on `PUBLIC_ROUTES` alone works, but bills a middleware run on every fetch.
- **Landing page copy:**
  - Keep `LANDING_FEATURES` true on the platforms each entry names, for example "offline" applies to the native apps only.
  - Keep the sign-up note about approval as long as sign-up is gated ([email-and-approval.md](./email-and-approval.md)).
- **New client-side sign-in path:** enter the app with `enterApp()` (`src/lib/auth/enter-app.ts`), a full page load, as the login and reset-password pages do. Don't use `router.push("/")`: the client router may still map `/` to the landing page.
- **Dark mode:** the signed-out pages use `.brand-backdrop` and `.brand-wordmark` from `globals.css`. They switch with the `.dark` class; the raw `primary-50`/`secondary-50` tints don't.
- **Only** the landing page declares `/` or `/pl` as its canonical. Never point a canonical or a sitemap entry at `/welcome`, at `www`, or at a preview URL.

## Verify

```bash
# Unit + integration
cd apps/web && pnpm test -- robots-and-sitemap seo-metadata middleware landing-page

# E2E
set -a && source apps/web/.env.local && set +a && cd apps/web && pnpm test:e2e -- seo landing

# Live
curl -sI https://drafto.eu/ | head -1                    # 200 signed out (the landing page), not a 307
curl -s https://drafto.eu/ | grep -o '<link rel="canonical"[^>]*>'   # href="https://drafto.eu" (root URL, no trailing slash)
curl -sI https://drafto.eu/welcome | grep -iE '^(HTTP|location)'    # 308 → /
curl -sI https://drafto.eu/robots.txt | head -1          # 200
curl -sI https://drafto.eu/sitemap.xml | head -1         # 200
curl -s https://drafto.eu/login | grep -o '<meta name="robots"[^>]*>'   # content="noindex, follow"
curl -s https://drafto.eu/sitemap.xml | grep -c '/login<'   # 0
curl -sI https://drafto.eu/pl/pomoc | head -1            # 200 in Polish, for any Accept-Language
curl -sI -H 'Accept-Language: pl' https://drafto.eu/support | grep -iE '^(HTTP|location|cache-control)'   # 307 → /pl/pomoc, private, no-store
curl -sI https://www.drafto.eu/ | grep -iE '^(HTTP|location)'   # 308 → https://drafto.eu/, no TLS error
curl -sI https://drafto.eu/.well-known/apple-app-site-association | head -1   # 200
curl -sI https://drafto.eu/.well-known/assetlinks.json | head -1   # 200, no redirect (ADR-0074)
curl -s -o /dev/null -w '%{http_code}\n' https://app-site-association.cdn-apple.com/a/v1/drafto.eu  # 200 once Apple's CDN refreshes
```
