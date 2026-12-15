import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_E2E_SKIP_REASON, getAdminCredentials } from "./helpers/admin-credentials";

/**
 * Admin — Accounts panel: closing it with the ✕ button or Escape.
 *
 * Runs in the `chromium-admin` project, signed in as E2E_ADMIN_EMAIL (see
 * admin.setup.ts). That project is only registered when the admin E2E variables
 * are set; the skip below covers running this file some other way.
 */
const hasAdminCredentials = getAdminCredentials() !== null;

const HEADING = "Admin — Accounts";

async function openAdminPanel(page: Page) {
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: HEADING })).toBeVisible({ timeout: 10000 });
}

async function expectClosesWithoutReload(page: Page, close: () => Promise<void>) {
  // A full reload fires the page's load event; a soft navigation doesn't.
  let loads = 0;
  page.on("load", () => {
    loads += 1;
  });

  // The server-rendered panel is visible before it hydrates, and a click or
  // Escape before then does nothing — so retry until the navigation happens.
  await expect(async () => {
    if (new URL(page.url()).pathname !== "/") await close();
    await page.waitForURL((url) => url.pathname === "/", { timeout: 2000 });
  }).toPass({ timeout: 15000 });

  await expect(page.getByRole("heading", { name: HEADING })).toBeHidden();
  await expect(page.getByTestId("notebooks-pane")).toBeVisible();
  expect(loads).toBe(0);
}

test.describe("Admin panel close button", () => {
  test.skip(!hasAdminCredentials, ADMIN_E2E_SKIP_REASON);

  test("shows a close button next to the heading", async ({ page }) => {
    await openAdminPanel(page);

    const headerRow = page.getByRole("heading", { name: HEADING }).locator("..");
    await expect(headerRow.getByRole("button", { name: "Close admin" })).toBeVisible();
  });

  test("clicking the close button closes the panel without a reload", async ({ page }) => {
    await openAdminPanel(page);

    // Bounded, so a click racing the navigation can't wait out the retry loop
    // for a button that has already unmounted.
    await expectClosesWithoutReload(page, () =>
      page.getByRole("button", { name: "Close admin" }).click({ timeout: 1000 }),
    );
  });

  test("pressing Escape closes the panel without a reload", async ({ page }) => {
    await openAdminPanel(page);

    await expectClosesWithoutReload(page, () => page.keyboard.press("Escape"));
  });
});

const STATS_SECTIONS = [
  "Needs attention",
  "App store ratings",
  "Platform limits",
  "Activation",
  "Writers",
  "Depth",
  "Sign-ups",
  "Active users and retention",
];

test.describe("Admin product metrics", () => {
  test.skip(!hasAdminCredentials, ADMIN_E2E_SKIP_REASON);

  test("the admin panel links to /admin/stats, which shows every section", async ({ page }) => {
    await openAdminPanel(page);
    const metricsLink = page.getByRole("link", { name: "Product metrics" });
    await expect(metricsLink).toHaveClass(/\bui-link\b/);
    await metricsLink.click();

    await page.waitForURL((url) => url.pathname === "/admin/stats", { timeout: 15000 });
    await expect(page.getByRole("heading", { level: 1, name: "Product metrics" })).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(STATS_SECTIONS);

    // The weekly hosting-usage readout (ADR-0093): its readings, or why there are none.
    await expect(page.getByTestId("metrics-section-platform-limits")).toContainText(
      /No dashboard readout yet|Vercel — |Supabase — /,
    );

    // The weekly store ratings (ADR-0118): one row per store, or why there are none.
    await expect(page.getByRole("heading", { level: 2, name: "App store ratings" })).toBeVisible();
    await expect(page.getByTestId("metrics-section-store-ratings")).toContainText(
      /Not set up yet|iOS/,
    );

    // The page scrolls inside the app shell, which clips overflow: the last section must be
    // reachable, not cut off below the fold.
    const last = page.getByRole("heading", { level: 2, name: STATS_SECTIONS.at(-1) });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
  });
});

/** The notebooks pane (`w-60`) and the note list (300 px), beside the editor's column from `lg` up. */
const LISTS_WIDTH = 240 + 300;
/** The /admin/stats root's `max-w-4xl`. */
const STATS_MAX_WIDTH = 896;
const LAYOUT_VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1466, height: 900 },
  { width: 1920, height: 1080 },
];

interface AdminNote {
  id: string;
  notebookName: string;
}

/**
 * Creates a note in the admin's most recently updated notebook, over the admin's own
 * session. The admin always has one: the (app) layout creates a default notebook. The
 * run-end teardown deletes only the E2E user's data, so the test deletes the note itself
 * with `deleteAdminNote`.
 */
async function createAdminNote(request: APIRequestContext): Promise<AdminNote> {
  const notebooksRes = await request.get("/api/notebooks");
  expect(notebooksRes.ok()).toBe(true);
  const notebooks = (await notebooksRes.json()) as { id: string; name: string }[];
  const notebook = notebooks[0];
  if (!notebook) throw new Error("The admin account has no notebook");

  const noteRes = await request.post(`/api/notebooks/${notebook.id}/notes`);
  expect(noteRes.ok()).toBe(true);
  const { id } = (await noteRes.json()) as { id: string };
  return { id, notebookName: notebook.name };
}

async function setNoteTitle(request: APIRequestContext, noteId: string, title: string) {
  const res = await request.patch(`/api/notes/${noteId}`, { data: { title } });
  expect(res.ok()).toBe(true);
}

/** Waits until the note's saved content, as the API returns it, contains `text`. */
async function expectSavedContent(request: APIRequestContext, noteId: string, text: string) {
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/notes/${noteId}`);
        return res.ok() ? JSON.stringify(await res.json()) : "";
      },
      { timeout: 15000 },
    )
    .toContain(text);
}

/** Selects the notebook, then clicks the note's row in the list. */
async function openNote(page: Page, notebookName: string, noteTitle: string) {
  await page
    .getByTestId("notebooks-pane")
    .getByText(notebookName, { exact: true })
    .click({ timeout: 2000 });
  await page.getByTestId("notes-pane").getByText(noteTitle).click({ timeout: 3000 });
}

/**
 * Moves the note to the trash, then deletes it for good, leaving nothing behind. A failed
 * step fails the test and names the note left in the admin account. The checks are soft,
 * so called from a `finally`, they don't replace the error that failed the test body.
 */
async function deleteAdminNote(request: APIRequestContext, noteId: string | null) {
  if (!noteId) return;
  const trashed = await request.delete(`/api/notes/${noteId}`);
  expect.soft(trashed.status(), `moving admin note ${noteId} to the trash`).toBe(200);
  // An untrashed note can't be deleted for good: that request would only 404.
  if (!trashed.ok()) return;
  const deleted = await request.delete(`/api/notes/${noteId}/permanent`);
  expect.soft(deleted.status(), `deleting admin note ${noteId} for good`).toBe(200);
}

test.describe("Admin pages take the editor's column", () => {
  test.skip(!hasAdminCredentials, ADMIN_E2E_SKIP_REASON);

  for (const viewport of LAYOUT_VIEWPORTS) {
    test(`at ${viewport.width}×${viewport.height}, /admin/stats has no squeezed "Select a note" beside it`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto("/admin/stats");
      await expect(page.getByRole("heading", { level: 1, name: "Product metrics" })).toBeVisible({
        timeout: 15000,
      });

      await expect(page.getByText("Select a note")).toBeHidden();

      // The page takes the editor's whole column, up to its own max width.
      const stats = page.getByTestId("admin-stats");
      const box = await stats.boundingBox();
      if (!box) throw new Error("The admin-stats panel has no bounding box");
      const expectedWidth = Math.min(STATS_MAX_WIDTH, viewport.width - LISTS_WIDTH);
      expect(Math.abs(box.width - expectedWidth)).toBeLessThanOrEqual(1);

      // Wide tables scroll inside their cards: no card's content spills past the card,
      // and the panel itself never scrolls sideways.
      const cards = page.locator('[data-testid^="metrics-section-"]');
      expect(await cards.count()).toBeGreaterThan(0);
      const spilling = await cards.evaluateAll((elements) =>
        elements
          .filter((element) => element.scrollWidth > element.clientWidth + 1)
          .map((element) => element.getAttribute("data-testid")),
      );
      expect(spilling).toEqual([]);
      const scrollsSideways = await stats.evaluate(
        (element) => element.scrollWidth > element.clientWidth + 1,
      );
      expect(scrollsSideways).toBe(false);
    });
  }

  test("an open note is still open and editable after a visit to the admin pages", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1466, height: 900 });
    const noteTitle = `E2E admin layout note ${randomUUID().slice(0, 8)}`;
    let noteId: string | null = null;

    try {
      const note = await createAdminNote(page.request);
      noteId = note.id;
      await setNoteTitle(page.request, note.id, noteTitle);

      await page.goto("/");
      const titleInput = page.getByRole("textbox", { name: "Note title" });
      // A click before the page hydrates does nothing, so retry until the note opens.
      await expect(async () => {
        await openNote(page, note.notebookName, noteTitle);
        await expect(titleInput).toHaveValue(noteTitle, { timeout: 3000 });
      }).toPass({ timeout: 20000 });
      const editor = page.locator("main [contenteditable='true']").first();
      await expect(editor).toBeVisible({ timeout: 10000 });
      await editor.click();
      await page.keyboard.type("Before the admin pages");
      await expectSavedContent(page.request, note.id, "Before the admin pages");

      // Admin, through the menu, then the product metrics page.
      await page.getByRole("button", { name: "App menu" }).click();
      await page.getByTestId("admin-button").click();
      await page.waitForURL((url) => url.pathname === "/admin", { timeout: 15000 });
      await page.getByRole("link", { name: "Product metrics" }).click();
      await page.waitForURL((url) => url.pathname === "/admin/stats", { timeout: 15000 });
      await expect(page.getByRole("heading", { level: 1, name: "Product metrics" })).toBeVisible({
        timeout: 15000,
      });
      // The page has the editor's column to itself.
      await expect(titleInput).toBeHidden();
      await expect(page.getByText("Select a note")).toBeHidden();

      // Back to admin, then close it with ✕.
      await page.getByRole("link", { name: "Back to admin" }).click();
      await page.waitForURL((url) => url.pathname === "/admin", { timeout: 15000 });
      await expect(async () => {
        if (new URL(page.url()).pathname !== "/") {
          await page.getByRole("button", { name: "Close admin" }).click({ timeout: 1000 });
        }
        await page.waitForURL((url) => url.pathname === "/", { timeout: 2000 });
      }).toPass({ timeout: 15000 });

      // The same note is open, and still takes typing.
      await expect(titleInput).toBeVisible();
      await expect(titleInput).toHaveValue(noteTitle);
      await expect(editor).toBeVisible();
      await expect(editor).toContainText("Before the admin pages");
      await editor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" and after");
      await expect(editor).toContainText("Before the admin pages and after");
      // The edit reaches the server, so the shown-again editor still saves. Waiting for it
      // also keeps the delete in `finally` from racing a save still in flight.
      await expectSavedContent(page.request, note.id, "Before the admin pages and after");
    } finally {
      await deleteAdminNote(page.request, noteId);
    }
  });

  test("picking a note while /admin is open closes the panel and opens the note", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1466, height: 900 });
    const noteTitle = `E2E admin pick note ${randomUUID().slice(0, 8)}`;
    let noteId: string | null = null;

    try {
      const note = await createAdminNote(page.request);
      noteId = note.id;
      await setNoteTitle(page.request, note.id, noteTitle);

      await openAdminPanel(page);
      // A click before the page hydrates does nothing, so retry until the panel closes.
      await expect(async () => {
        if (new URL(page.url()).pathname !== "/") {
          await openNote(page, note.notebookName, noteTitle);
        }
        await page.waitForURL((url) => url.pathname === "/", { timeout: 2000 });
      }).toPass({ timeout: 20000 });
      await expect(page.getByRole("heading", { name: HEADING })).toBeHidden();
      await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(noteTitle, {
        timeout: 15000,
      });
    } finally {
      await deleteAdminNote(page.request, noteId);
    }
  });
});
