# 0123 — Signed-Out Requests for Unknown Paths Get a 404 from the Middleware

- **Status**: Accepted
- **Date**: 2026-12-21
- **Authors**: Jakub Anderwald (with Claude Code)
- **Amends**: [0054](./0054-keep-machine-traffic-out-of-session-middleware.md) (what a signed-out request gets when its path is neither public nor `/`)

## Context

The Vercel team behind drafto.eu is on Hobby: 4 hours of Fluid Active CPU per 30 days, and at the limit every project on the team is paused. The weekly readout ([ADR-0093](./0093-weekly-hosting-usage-readout.md)) of 2026-12-20 put it at 2h 54m (72.5%, `warn`).

The Vercel dashboard for Nov 20 – Dec 20:

| Source              | Active CPU |
| ------------------- | ---------- |
| drafto functions    | 1h 16m     |
| drafto middleware   | 49m 30s    |
| routista middleware | 34m 56s    |
| routista functions  | 15m 11s    |

Hobby keeps per-route figures for 12 hours. In the production sample of Dec 20 19:50 – Dec 21 07:50:

- `/login` was rendered 160 times and used 14 s of CPU, about 88 ms a render. It was the second most expensive route, after `/api/mcp`.
- In the same window the middleware answered 162 requests with a redirect.
- Sentry's transaction names for the last 30 days show what such requests ask for: `/wp-admin/install.php`, `/xmlrpc.php`, `/wp-json/wp/v2/users`, `/.well-known/agent-card.json`, `/llms.txt`, `/app-ads.txt`. None is a page of ours.

Since [ADR-0054](./0054-keep-machine-traffic-out-of-session-middleware.md), a signed-out request skips the Supabase client, but its answer was still the same for every path that is neither public nor `/`: a 307 to `/login`. A scanner or crawler follows it, so one probe cost:

1. a middleware run for the probed path;
2. a second middleware run for `/login`;
3. a render of `/login`, which is never static because the root layout reads the CSP nonce ([ADR-0069](./0069-web-nonce-csp-and-security-headers.md)).

Scaled from the sample, the `/login` renders alone are about 14 minutes of CPU per 30 days.

## Decision

A request without a verified session, for a path that is neither public nor `/`, gets one of three answers (`updateSession` in `apps/web/src/lib/supabase/middleware.ts`):

1. **An `/api/*` path: as before.** A `fetch()` gets 401 JSON, and a browser navigation (`Sec-Fetch-Mode: navigate`) gets the 307 to `/login`.
2. **A path in `SIGN_IN_ROUTES`: the 307 to `/login`, as before.** The list holds:
   - the pages behind the session gate: `/admin`, `/settings`, `/design-system`, `/sentry-example-page`, `/waiting-for-approval`;
   - `/notebooks` and `/notes`. The web has no page there, but the mobile app claims both as Universal Links and App Links, and such a link opens in the browser when the app isn't installed.
3. **Any other path: a 404 from the middleware itself.** The body is a small fixed HTML page: "Page not found", a link to `/`, `noindex`, and no script or style, so it needs nothing from the CSP.
   - When the session lookup cleared a stale cookie, the 404 carries the cleared cookie and Supabase's no-cache headers, as the landing-page rewrite does. No redirect follows a 404, so no later request to `/login` would clear it.

A signed-in request is unchanged. An approved user's request for an unknown path still reaches the app, which renders its own not-found page, and an unapproved user still goes to `/waiting-for-approval`.

`apps/web/__tests__/unit/middleware-app-routes.test.ts` walks `src/app` and fails when a signed-out request for any page or route handler gets a 404. So a page added behind the session gate and left out of `SIGN_IN_ROUTES` fails the test, not a visitor.

## Consequences

- **Positive**:
  - A probe costs one middleware run, with no second run and no render of `/login`.
  - Crawlers get a real 404 for a path that doesn't exist, not a redirect to a login form. Agents that probe `/.well-known/*` or `/llms.txt` get a clear "not here".
- **Negative**:
  - A new page behind the session gate must be added to `SIGN_IN_ROUTES`. The test above catches a missing entry.
  - A signed-out person who mistypes a URL sees the bare "Page not found" page, not the login page. It is unstyled: the middleware has no stylesheet to give it.
- **Neutral**:
  - The middleware still runs for every probe. That cost stays.
  - A signed-out client can now tell a page behind the session gate (307) from a path that doesn't exist (404). The repository is public, so the list was never secret.
  - The matcher exclusions of ADR-0054 are unchanged. The MCP OAuth probe paths still skip the middleware and get the app's rendered 404. Whether the middleware's 404 would cost less for them hasn't been measured.

## Alternatives Considered

- **Let the request through to the app's not-found page.** It skips the redirect, but renders `/_not-found` per request: 31 renders used 2.64 s of CPU in the same sample, about 85 ms each.
- **Exclude everything but our own routes in the matcher.** The middleware would not run for a probe at all, but the app would render its not-found page as above, and the session gate would hang on one allowlist regex.
- **Deny scanner paths in the Vercel Firewall.** A deny list of what scanners ask for never ends. The list of our own pages has seven entries.
- **Redirect only a browser navigation (`Sec-Fetch-Mode: navigate`).** Scanners that drive a real browser would keep the redirect, and browsers without Fetch Metadata would lose it.
- **Make `/login` static.** It can't be while the root layout reads the nonce (ADR-0069).
