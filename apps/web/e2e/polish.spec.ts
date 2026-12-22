import type { BrowserContext, ConsoleMessage, Page } from "@playwright/test";
import { expect, test } from "./helpers/test";

/**
 * Polish texts (#1033). Visitors don't get Polish yet (`POLISH_ENABLED` in
 * `src/lib/i18n/config.ts`), so these set the `drafto_lang` cookie by hand.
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

  test.describe("with a Polish browser", () => {
    test.use({ locale: "pl-PL" });

    test("still shows English while Polish is switched off", async ({ page }) => {
      await page.goto("/login");
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.getByRole("heading", { level: 1, name: "Log In" })).toBeVisible();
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

test("settings render in Polish", async ({ page, context }) => {
  await choosePolish(context);
  const errors = collectHydrationErrors(page);

  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Ustawienia" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Klucze API" })).toBeVisible();
  expect(errors).toEqual([]);
});
