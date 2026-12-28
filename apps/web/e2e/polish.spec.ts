import type { BrowserContext, ConsoleMessage, Page } from "@playwright/test";
import { expect, test } from "./helpers/test";

/**
 * Polish texts, who gets them, and switching (docs/features/localization.md). The signed-in tests
 * choose Polish with the `drafto_lang` cookie, as the Language setting does.
 */

const ORIGIN = "http://localhost:3000";
const HYDRATION_ERROR = /#(?:418|419|422|423|425)\b|hydrat|Switched to client rendering/i;

async function choosePolish(context: BrowserContext): Promise<void> {
  await context.addCookies([{ name: "drafto_lang", value: "pl", url: ORIGIN }]);
}

function collectHydrationErrors(page: Page): string[] {
  const errors: string[] = [];
  const collect = (text: string) => {
    if (HYDRATION_ERROR.test(text)) errors.push(text);
  };
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error") collect(message.text());
  });
  page.on("pageerror", (error) => collect(error.message));
  return errors;
}

test.describe("signed out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("the login page renders in Polish on the server and in the browser", async ({
    page,
    context,
  }) => {
    await choosePolish(context);
    const errors = collectHydrationErrors(page);

    const response = await page.goto("/login");
    expect(await response?.text()).toContain('<html lang="pl"');
    await expect(page).toHaveTitle("Logowanie — Drafto");
    await expect(page.getByRole("heading", { level: 1, name: "Logowanie" })).toBeVisible();

    await page.getByRole("button", { name: "Zaloguj się", exact: true }).click();
    await expect(page.getByText("Podaj swój adres e-mail.")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("the switcher on the login page keeps what was typed", async ({ page }) => {
    const errors = collectHydrationErrors(page);
    await page.goto("/login");
    await page.getByLabel("Email").fill("someone@example.com");
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await expect(page.getByText("Please enter your password.")).toBeVisible();

    await page.getByRole("button", { name: "Polski" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Logowanie" })).toBeVisible();
    await expect(page.getByLabel("E-mail")).toHaveValue("someone@example.com");
    await expect(page.getByText("Podaj hasło.")).toBeVisible();

    await page.getByRole("button", { name: "English" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Log In" })).toBeVisible();
    await expect(page.getByLabel("Email")).toHaveValue("someone@example.com");
    expect(errors).toEqual([]);
  });

  test("switching the language keeps a pending password reset", async ({ page, context }) => {
    // The cookie the emailed link needs. A real request would send an email.
    const verifier = { name: "sb-e2e-auth-token-code-verifier", value: "pending", url: ORIGIN };
    await context.addCookies([verifier]);
    const authRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/auth/v1/")) authRequests.push(request.url());
    });

    await page.goto("/forgot-password");
    await page.getByRole("button", { name: "Polski" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");

    const kept = (await context.cookies()).find((cookie) => cookie.name === verifier.name);
    expect(kept?.value).toBe(verifier.value);
    expect(authRequests).toEqual([]);
  });

  test("a Polish page leads an English visitor to an English login page", async ({ page }) => {
    await page.goto("/pl");
    await page.getByRole("link", { name: "Zaloguj się" }).click();
    await expect(page).toHaveURL("/login");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page).toHaveTitle("Log in — Drafto");
  });

  test.describe("with a Polish browser", () => {
    test.use({ locale: "pl-PL" });

    test("gets Polish pages without choosing anything", async ({ page }) => {
      const errors = collectHydrationErrors(page);

      await page.goto("/");
      await expect(page).toHaveURL("/pl");
      await expect(page.locator("html")).toHaveAttribute("lang", "pl");
      await expect(page).toHaveTitle(/^Drafto — notatki/);

      await page.getByRole("link", { name: "Polityka prywatności" }).click();
      await expect(page).toHaveURL("/pl/polityka-prywatnosci");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Polityka prywatności");

      await page.goto("/login");
      await expect(page).toHaveURL("/login");
      await expect(page.getByRole("heading", { level: 1, name: "Logowanie" })).toBeVisible();
      expect(errors).toEqual([]);
    });

    test("stays in English after the switcher chose it", async ({ page }) => {
      await page.goto("/pl/pomoc");
      await page.getByRole("link", { name: "English" }).click();
      await expect(page).toHaveURL("/support");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");

      await page.goto("/");
      await expect(page).toHaveURL("/");
      await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
    });
  });
});

test("a note is created and saved in Polish, and stays Untitled in the database", async ({
  page,
  context,
}) => {
  await choosePolish(context);
  const errors = collectHydrationErrors(page);

  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await expect(page.getByRole("heading", { name: "Notatniki" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "Notatki" })).toBeVisible({ timeout: 15_000 });

  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/api\/notebooks\/[^/]+\/notes$/.test(new URL(response.url()).pathname),
  );
  await page.getByRole("button", { name: "Nowa notatka", exact: true }).click();
  const note: { title: string } = await (await created).json();
  expect(note.title).toBe("Untitled");

  await expect(page.getByTestId("note-item-active")).toContainText("Bez tytułu", {
    timeout: 15_000,
  });
  await expect(page.getByRole("textbox", { name: "Tytuł notatki" })).toHaveAttribute(
    "placeholder",
    "Bez tytułu",
  );
  await page.locator("[contenteditable='true']").first().click();
  await page.keyboard.type("Zażółć gęślą jaźń");
  await expect(page.getByText("Zapisano", { exact: true })).toBeVisible({ timeout: 15_000 });
  expect(errors).toEqual([]);
});

test("search finds an untitled note by the title it is shown with", async ({ page, context }) => {
  await choosePolish(context);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Notatki" })).toBeVisible({ timeout: 15_000 });

  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/api\/notebooks\/[^/]+\/notes$/.test(new URL(response.url()).pathname),
  );
  await page.getByRole("button", { name: "Nowa notatka", exact: true }).click();
  const note: { id: string } = await (await created).json();
  await expect(page.getByTestId("note-item-active")).toContainText("Bez tytułu", {
    timeout: 15_000,
  });

  await page.getByLabel("Szukaj notatek").first().click();
  const searched = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/notes/search",
  );
  await page.getByPlaceholder("Szukaj w notatkach i notatnikach...").fill("BEZ TYTUŁU");
  const found: { id: string }[] = await (await searched).json();
  expect(found.map(({ id }) => id)).toContain(note.id);
  await expect(page.getByTestId("search-results").getByText("Bez tytułu").first()).toBeVisible();
});

test("settings render in Polish", async ({ page, context }) => {
  await choosePolish(context);
  const errors = collectHydrationErrors(page);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Ustawienia" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Klucze API" })).toBeVisible();
  expect(errors).toEqual([]);
});
