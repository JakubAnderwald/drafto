import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/env";
import type { Database } from "@/lib/supabase/database.types";
import { getVerifiedSessionUser } from "@/lib/supabase/session-claims";
import { reportError } from "@/lib/report-error";

const PUBLIC_ROUTES = [
  "/login",
  "/signup",
  "/auth/callback",
  // macOS app sign-in and password-reset hand-off pages: the browser that lands here is
  // signed out — the session belongs to the app, not to drafto.eu.
  "/auth/desktop",
  // The factory browser runner's one-time-link sign-in: the browser that lands here is signed
  // out. The route itself answers 404 outside dev-backed Vercel previews.
  "/auth/test-sign-in",
  // Sign in with Apple's return URL for account deletion on Android and macOS: Apple POSTs
  // the answer cross-site, so the request carries no session. The route relays it to the app.
  "/auth/apple/revocation",
  "/forgot-password",
  "/reset-password",
  // `config.matcher` in `middleware.ts` already skips these two, so the entries are a backstop.
  "/api/health",
  "/api/mcp",
  "/api/webhooks",
  // Native apps call it with a bearer token and no cookie; the route authenticates itself.
  "/api/account",
  // Vercel Cron calls it with the cron secret and no cookie; the route authenticates itself
  // (cron secret or a signed-in admin), never through the x-verified-* headers.
  "/api/cron",
  // Public account-deletion explainer that store reviewers must reach signed out.
  "/account/delete",
  // Legal and support pages: the store listings link here, so App Store / Play reviewers
  // and signed-out visitors must reach them. Prefix match: any future /privacy/* or
  // /support/* route is public too — keep those static.
  "/privacy",
  "/support",
  // Fetched signed out by crawlers and the Apple / Google app-link verifiers, none of which
  // follow a redirect to /login. `config.matcher` in `middleware.ts` already skips these, so
  // this entry is only a backstop.
  "/robots.txt",
  "/sitemap.xml",
  "/.well-known/apple-app-site-association",
  "/.well-known/assetlinks.json",
  // mcptry fetches it signed out to verify the `eu.drafto/mcp` listing's maintainer.
  "/.well-known/mcptry-verify.txt",
];

// Where a signed-out page request is sent to `/login` (ADR-0123). Any other path that isn't
// public gets a 404, so a new page behind the session gate must be listed here:
// `__tests__/unit/middleware-app-routes.test.ts` fails until it is.
const SIGN_IN_ROUTES = [
  "/admin",
  "/settings",
  "/design-system",
  "/sentry-example-page",
  "/waiting-for-approval",
  // No page on the web: the mobile app claims these paths as Universal Links and App Links
  // (`public/.well-known/apple-app-site-association`, `intentFilters` in
  // `apps/mobile/app.config.ts`). Without the app installed, such a link opens in the browser.
  "/notebooks",
  "/notes",
];

// Where signed-out `/` is rewritten to (`src/app/welcome/page.tsx`).
const LANDING_PAGE_PATH = "/welcome";

function matchesRoute(routes: string[], pathname: string): boolean {
  return routes.some((route) => pathname === route || pathname.startsWith(route + "/"));
}

function isPublicRoute(pathname: string): boolean {
  return matchesRoute(PUBLIC_ROUTES, pathname);
}

// A signed-out request for this path has somewhere to sign in for: a page behind the session
// gate, or any `/api/*` URL (a `fetch()` gets its 401, a navigation its redirect).
function leadsToSignIn(pathname: string): boolean {
  return pathname.startsWith("/api/") || matchesRoute(SIGN_IN_ROUTES, pathname);
}

// No script and no style, so the page needs nothing from the CSP `middleware.ts` puts on it.
const NOT_FOUND_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="robots" content="noindex"><title>Page not found | Drafto</title></head>' +
  '<body><h1>Page not found</h1><p><a href="/">Go to Drafto</a></p></body></html>';

// The answer to a signed-out request for a path that is neither public nor behind the session
// gate. Scanners and crawlers ask for `/wp-admin/…`, `/llms.txt` and the like around the clock.
// Answering here costs one middleware run. A redirect to `/login` would add a second run and a
// render of the login page, and each bills Vercel Active CPU (ADR-0123).
function notFound(): NextResponse {
  return new NextResponse(NOT_FOUND_HTML, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

type PendingCookie = { name: string; value: string; options?: Record<string, unknown> };

// Puts the cookie changes a session lookup queued, and the no-cache headers Supabase sends with
// them, on a response built in place of the pass-through one that would have carried them.
function applySessionChanges(
  response: NextResponse,
  cookies: PendingCookie[],
  headers: Record<string, string>,
): NextResponse {
  for (const { name, value, options } of cookies) {
    response.cookies.set(name, value, options);
  }
  for (const [name, value] of Object.entries(headers)) {
    response.headers.set(name, value);
  }
  return response;
}

// @supabase/ssr names its cookies `sb-<project ref>-auth-token` (chunked as `.0`, `.1`…, plus
// `-code-verifier` during PKCE) unless a client sets `cookieOptions.name`. None of ours do
// (`client.ts`, `server.ts`, this file). If one ever does, change this check with it, or every
// signed-in request is treated as signed out.
function hasSupabaseCookie(request: NextRequest): boolean {
  return request.cookies.getAll().some(({ name }) => name.startsWith("sb-"));
}

// An API call made with `fetch()`. Browsers send `Sec-Fetch-Mode: navigate` only when they load a
// page, so an `/api/*` URL opened in the address bar keeps the redirect and a signed-out user
// lands on the login page instead of a raw JSON error. `fetch()` never sends `navigate`.
function isApiRequest(request: NextRequest): boolean {
  return (
    request.nextUrl.pathname.startsWith("/api/") &&
    request.headers.get("sec-fetch-mode") !== "navigate"
  );
}

type ApiDenial = { status: 401 | 403; error: string };

const UNAUTHORIZED: ApiDenial = { status: 401, error: "Unauthorized" };
const FORBIDDEN: ApiDenial = { status: 403, error: "Forbidden" };

// Turns away a request the gate below doesn't let through. A page gets a 307 to `pagePath`. An API
// call gets a JSON error instead: `fetch()` follows redirects, so a 307 would hand the caller the
// login page's HTML (a 200, or a 405 for a non-GET) and the client would never see the 401 that
// `handleAuthError` (`src/lib/handle-auth-error.ts`) acts on.
function denyRequest(request: NextRequest, apiDenial: ApiDenial, pagePath: string): NextResponse {
  if (isApiRequest(request)) {
    return NextResponse.json({ error: apiDenial.error }, { status: apiDenial.status });
  }
  const url = request.nextUrl.clone();
  url.pathname = pagePath;
  return NextResponse.redirect(url);
}

export async function updateSession(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // The landing page's own route is reached only through the rewrite of signed-out `/` below,
  // which doesn't pass through middleware again. A direct visit goes to `/`, so the page has a
  // single public URL.
  if (pathname === LANDING_PAGE_PATH) {
    const homeUrl = request.nextUrl.clone();
    homeUrl.pathname = "/";
    return NextResponse.redirect(homeUrl, 308);
  }

  // Track cookies set by Supabase SSR so we can re-apply them
  // if we replace supabaseResponse later (e.g., to inject auth headers).
  let pendingCookies: PendingCookie[] = [];
  // The no-cache headers Supabase sends with any auth-cookie write, so a cache never stores a
  // response that sets someone's session.
  let pendingHeaders: Record<string, string> = {};

  let supabaseResponse = NextResponse.next({
    request,
  });

  // Without a Supabase cookie there is no session, so getClaims() could only return no user. Skip
  // building the client: crawlers, bot probes and signed-out visitors take this path, and each
  // middleware run bills Vercel Active CPU. They then take the same signed-out branches below.
  const supabase = hasSupabaseCookie(request)
    ? createServerClient<Database>(
        env.NEXT_PUBLIC_SUPABASE_URL,
        env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
        {
          global: {
            headers: { "x-drafto-client": "web" },
          },
          cookies: {
            getAll() {
              return request.cookies.getAll();
            },
            setAll(cookiesToSet, headers) {
              pendingCookies = cookiesToSet;
              pendingHeaders = { ...pendingHeaders, ...headers };
              cookiesToSet.forEach(({ name, value }) => {
                request.cookies.set(name, value);
              });
              supabaseResponse = NextResponse.next({
                request,
              });
              cookiesToSet.forEach(({ name, value, options }) => {
                supabaseResponse.cookies.set(name, value, options);
              });
            },
          },
        },
      )
    : null;

  // The session is verified locally against the project's cached JWKS, not with a call to
  // Supabase Auth per request (ADR-0098). A session about to expire is still refreshed, and the
  // new cookies go through `setAll` above. A bad, tampered or expired-and-unrefreshable token
  // reads as signed out.
  const user = supabase ? await getVerifiedSessionUser(supabase.auth) : null;

  // Public routes: allow access regardless of auth state
  if (isPublicRoute(pathname)) {
    return supabaseResponse;
  }

  // Signed-out `/` is the public landing page; signed-in users get the app at the same URL.
  // A rewrite keeps the URL and answers 200. The old 307 to /login made Google index the login
  // form under `/` and ignore /login's own canonical. When the session lookup cleared a stale
  // cookie, Supabase's no-cache headers go with it. Unlike `next()`, a bare `rewrite()` forwards
  // no request headers, so they are passed explicitly: the page renders with the CSP nonce
  // `middleware.ts` put on them.
  if (!user && pathname === "/") {
    const landingUrl = request.nextUrl.clone();
    landingUrl.pathname = LANDING_PAGE_PATH;
    const landingResponse = NextResponse.rewrite(landingUrl, {
      request: { headers: request.headers },
    });
    return applySessionChanges(landingResponse, pendingCookies, pendingHeaders);
  }

  // No user: an API call gets 401, a page behind the session gate goes to login, and any other
  // path isn't ours. (A user implies a client; the check just narrows the type.)
  if (!user || !supabase) {
    if (!leadsToSignIn(pathname)) {
      // The 404 is the last answer the browser gets for this path. A stale cookie the session
      // lookup cleared is cleared with it, or each later request for such a path retries the
      // refresh.
      return applySessionChanges(notFound(), pendingCookies, pendingHeaders);
    }
    return denyRequest(request, UNAUTHORIZED, "/login");
  }

  // Check if user is approved
  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("is_approved")
    .eq("id", user.id)
    .single();

  if (profileError) {
    // Once a minute at most, like session-claims.ts: a Supabase outage fails every request.
    reportError(profileError, "middleware:profile-query", { throttleMs: 60_000 });
    return denyRequest(request, UNAUTHORIZED, "/login");
  }

  // Waiting-for-approval page: allow unapproved users to see it
  if (pathname === "/waiting-for-approval") {
    if (profile?.is_approved) {
      // Approved users shouldn't be on this page
      const homeUrl = request.nextUrl.clone();
      homeUrl.pathname = "/";
      return NextResponse.redirect(homeUrl);
    }
    return supabaseResponse;
  }

  // Unapproved user: an API call gets 403, a page goes to the waiting page
  if (!profile?.is_approved) {
    return denyRequest(request, FORBIDDEN, "/waiting-for-approval");
  }

  // Forward verified auth state to route handlers so they can skip
  // the redundant getUser() + profiles query (the token's signature and the profile were
  // checked above, so the id is the verified `sub` claim).
  // Safe: Next.js middleware controls the request object — clients cannot
  // forge these headers because middleware overwrites them before forwarding.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-verified-user-id", user.id);
  requestHeaders.set("x-verified-user-email", user.email);
  supabaseResponse = NextResponse.next({
    request: { headers: requestHeaders },
  });
  // Re-apply Supabase auth cookies that were set during session refresh
  for (const { name, value, options } of pendingCookies) {
    supabaseResponse.cookies.set(name, value, options);
  }

  return supabaseResponse;
}
