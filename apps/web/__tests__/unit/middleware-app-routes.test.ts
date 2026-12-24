import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-anon-key",
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

const { updateSession } = await import("@/lib/supabase/middleware");
const { PUBLIC_PAGES } = await import("@/lib/i18n/public-pages");

// `import.meta.url` is an http: URL under jsdom, so resolve from the file path instead.
const APP_DIR = path.resolve(__dirname, "../../src/app");

// The files that make a URL answer: a page, or a route handler.
const ROUTE_FILE = /^(page|route)\.(ts|tsx|js|jsx)$/;

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return ROUTE_FILE.test(entry.name) ? [full] : [];
  });
}

// `src/app/(app)/admin/stats/page.tsx` → `/admin/stats`; `[id]` → a sample value.
function urlPathOf(file: string): string {
  const segments = path
    .relative(APP_DIR, path.dirname(file))
    .split(path.sep)
    .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment))
    .map((segment) => (segment.startsWith("[") ? "sample" : segment));
  return "/" + segments.join("/");
}

const APP_ROUTES = [...new Set(routeFiles(APP_DIR).map(urlPathOf))].sort();

// A signed-out request for a path that is neither public nor in SIGN_IN_ROUTES gets a 404 from
// the middleware (ADR-0123). A page added behind the session gate and left out of that list
// would answer signed-out visitors "Page not found" instead of sending them to /login.
describe("Middleware and the app's routes", () => {
  it("finds the app's pages and route handlers", () => {
    expect(APP_ROUTES).toContain("/");
    expect(APP_ROUTES).toContain("/settings");
    expect(APP_ROUTES).toContain("/api/notes/sample");
  });

  it("finds the route file behind every public page", () => {
    // Middleware rewrites the Polish addresses to these; a moved page would answer them with a 404.
    for (const { route } of Object.values(PUBLIC_PAGES)) expect(APP_ROUTES).toContain(route);
  });

  it.each(APP_ROUTES)("does not answer a signed-out request for %s with a 404", async (route) => {
    const response = await updateSession(new NextRequest(new URL(route, "http://localhost:3000")));

    expect(
      response.status,
      `${route} is neither in PUBLIC_ROUTES nor in SIGN_IN_ROUTES (src/lib/supabase/middleware.ts)`,
    ).not.toBe(404);
  });
});
