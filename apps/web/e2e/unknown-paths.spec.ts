import { expect, test } from "@playwright/test";

/**
 * A signed-out request for a path that is no page of ours gets a 404 from the middleware
 * (ADR-0123). Scanners and crawlers ask for such paths around the clock, and a redirect to
 * /login would add a second middleware run and a render of the login page for each. A page
 * behind the session gate sends a signed-out visitor to /login.
 */

test.describe("Paths that are no page (signed out)", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const path of ["/wp-admin/install.php", "/llms.txt", "/.well-known/agent-card.json"]) {
    test(`${path} answers 404 instead of redirecting to /login`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });

      expect(response.status()).toBe(404);
      expect(response.headers()["location"]).toBeUndefined();
      expect(await response.text()).toContain("Page not found");
    });
  }

  test("a POST to such a path answers 404 too", async ({ request }) => {
    const response = await request.post("/xmlrpc.php", { maxRedirects: 0, data: "" });

    expect(response.status()).toBe(404);
  });

  test("the 404 page links to the home page", async ({ page }) => {
    const response = await page.goto("/no-such-page");

    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();

    await page.getByRole("link", { name: "Go to Drafto" }).click();

    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.getByRole("heading", { level: 1, name: "Drafto" })).toBeVisible();
  });

  for (const path of ["/settings", "/admin", "/notes/7d0c6f0e", "/notebooks/7d0c6f0e"]) {
    test(`${path} sends a signed-out visitor to /login`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });

      expect(response.status()).toBe(307);
      expect(new URL(response.headers()["location"], response.url()).pathname).toBe("/login");
    });
  }
});

test.describe("Paths that are no page (signed in)", () => {
  test("the app answers with its own not-found page", async ({ page }) => {
    const response = await page.goto("/no-such-page");

    expect(response?.status()).toBe(404);
    // Not the middleware's page: the request reached the app.
    await expect(page.getByRole("link", { name: "Go to Drafto" })).toHaveCount(0);
  });
});
