import { get } from "node:http";
import { expect, test } from "@playwright/test";

/**
 * Crawlers and app-link verifiers visit signed out and don't follow a redirect to /login.
 * robots.txt, the sitemap and the `.well-known` association files must answer directly, and
 * the public pages must name their canonical URL on the apex host.
 */

test.describe("Search engine and app-link files (signed out)", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("robots.txt is served and points at the sitemap", async ({ request }) => {
    const response = await request.get("/robots.txt", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expect(await response.text()).toContain("Sitemap: https://drafto.eu/sitemap.xml");
  });

  test("sitemap.xml is served and lists the landing and sign-up pages, not login", async ({
    request,
  }) => {
    const response = await request.get("/sitemap.xml", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    const body = await response.text();
    expect(body).toContain("<loc>https://drafto.eu/</loc>");
    expect(body).toContain("<loc>https://drafto.eu/signup</loc>");
    expect(body).toContain("<loc>https://drafto.eu/pl/rejestracja</loc>");
    expect(body).toContain('hreflang="pl" href="https://drafto.eu/pl/rejestracja"');
    expect(body).not.toContain("<loc>https://drafto.eu/login</loc>");
  });

  test("the Universal Links association file is served as JSON", async ({ request }) => {
    const response = await request.get("/.well-known/apple-app-site-association", {
      maxRedirects: 0,
    });

    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("application/json");
    expect(await response.json()).toHaveProperty("applinks");
  });

  // Google's Digital Asset Links verifier refuses redirects, so this must be a direct 200 (ADR-0074).
  test("the Android App Links association file is served as JSON", async ({ request }) => {
    const response = await request.get("/.well-known/assetlinks.json", { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("application/json");
    const statements: unknown = await response.json();
    expect(Array.isArray(statements)).toBe(true);
    expect(statements).toMatchObject([{ target: { package_name: "eu.drafto.mobile" } }]);
  });

  test("the sign-up page declares its apex URL as canonical", async ({ page }) => {
    await page.goto("/signup");

    await expect(page).toHaveTitle("Sign up — Drafto");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://drafto.eu/signup",
    );
  });

  test("a public page names both of its languages, and each is served as its own page", async ({
    page,
  }) => {
    for (const [path, lang, canonical] of [
      ["/support", "en", "https://drafto.eu/support"],
      ["/pl/pomoc", "pl", "https://drafto.eu/pl/pomoc"],
    ]) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      expect(await response?.text()).toContain(`<html lang="${lang}"`);
      const alternate = (hreflang: string) =>
        page.locator(`link[rel="alternate"][hreflang="${hreflang}"]`);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", canonical);
      await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", canonical);
      await expect(alternate("en")).toHaveAttribute("href", "https://drafto.eu/support");
      await expect(alternate("pl")).toHaveAttribute("href", "https://drafto.eu/pl/pomoc");
      await expect(alternate("x-default")).toHaveAttribute("href", "https://drafto.eu/support");
    }
  });

  test("a crawler without Accept-Language gets every address directly", async () => {
    // fetch() and Playwright's request add `Accept-Language`; node:http sends only what it is given.
    const paths = ["/", "/signup", "/privacy", "/support", "/account/delete", "/pl"];
    for (const path of [...paths, "/pl/rejestracja", "/pl/polityka-prywatnosci"]) {
      const status = await new Promise((resolve, reject) => {
        get(`http://localhost:3000${path}`, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on("error", reject);
      });
      expect(status, path).toBe(200);
    }
  });

  // Google folded the thin login form into `/` despite its self-canonical (ADR-0059).
  test("the login page is kept out of search results", async ({ page }) => {
    await page.goto("/login");

    await expect(page).toHaveTitle("Log in — Drafto");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  });

  test("auth utility pages are kept out of search results", async ({ page }) => {
    await page.goto("/forgot-password");

    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  });
});
