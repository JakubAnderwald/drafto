import { describe, expect, it } from "vitest";
import {
  AUTH_GENERIC_ERROR_MESSAGE,
  appleDeletionNotice,
  buildAttachmentSizeCss,
  buildFileBlockSizeCss,
  contentFullMessage,
  createTranslator,
  describeAccountDeletionFailure,
  describeAuthError,
  describeSignOut,
  duplicateNotebookNameMessage,
  englishTranslator,
  formatContentUsage,
  formatFileSize,
  formatMegabytes,
  formatRelativeTime,
  formatStorageUsage,
  storageFullMessage,
  validateCredentials,
} from "../../src";
import { pl } from "../../src/i18n/messages/pl";

const polish = createTranslator("pl", pl);
const MB = 1024 * 1024;

describe("createTranslator", () => {
  it("falls back to English for a message the language lacks, plural rules included", () => {
    const partial = createTranslator("pl", {});
    expect(partial.t("common.cancel")).toBe("Cancel");
    expect(partial.t("notebooks.noteCount", { count: 2 })).toBe("2 notes");
  });

  it("fills placeholders without reading a value as another placeholder", () => {
    expect(englishTranslator.t("notebooks.duplicateName", { name: "{name} $& x" })).toBe(
      'A notebook named "{name} $& x" already exists. Choose a different name.',
    );
  });

  it("gives the raw text to callers that insert elements", () => {
    expect(polish.template("auth.resetLinkSent")).toContain("{email}");
    expect(polish.template("notebooks.noteCount")).toBe("{count} notatki");
  });
});

describe("shared copy in Polish", () => {
  it("validates credentials", () => {
    expect(validateCredentials({ email: "", password: "123" }, "signup", polish)).toEqual({
      email: "Podaj swój adres e-mail.",
      password: "Hasło musi mieć co najmniej 6 znaków.",
    });
    expect(validateCredentials({ email: "x", password: "" }, "login", polish)).toEqual({
      email: "Podaj prawidłowy adres e-mail, na przykład imie@example.com.",
      password: "Podaj hasło.",
    });
  });

  it.each([
    [{ code: "invalid_credentials" }, "Nieprawidłowy e-mail lub hasło."],
    [{ status: 429 }, "Zbyt wiele prób. Odczekaj minutę i spróbuj ponownie."],
    [{ code: "user_already_exists" }, "Konto z tym adresem e-mail już istnieje. Zaloguj się."],
    [
      { code: "same_password", message: "New password should be different from the old password." },
      "Nowe hasło musi różnić się od poprzedniego.",
    ],
    [
      { message: "Password should be at least 8 characters." },
      "Hasło musi mieć co najmniej 8 znaków.",
    ],
    [{ code: "weak_password", message: "Too common" }, "Wybierz silniejsze hasło."],
  ])("describes the auth error %o", (error, message) => {
    expect(describeAuthError(error, polish).message).toBe(message);
  });

  it("never shows Supabase's English text for an unknown auth error", () => {
    const error = { message: "Database error saving new user" };
    expect(describeAuthError(error, polish).message).toBe("Coś poszło nie tak. Spróbuj ponownie.");
    expect(describeAuthError(error).message).toBe("Database error saving new user");
    expect(describeAuthError(null).message).toBe(AUTH_GENERIC_ERROR_MESSAGE);
  });

  it("describes sign-out and account deletion", () => {
    expect(describeSignOut(3, polish)).toEqual({
      message: "3 zmiany nie zostały zsynchronizowane i przepadną.",
      confirmLabel: "Wyloguj się mimo to",
    });
    expect(describeSignOut(0, polish).confirmLabel).toBe("Wyloguj się");
    expect(describeSignOut(null, polish).message).toMatch(/przepadną/);
    expect(describeAccountDeletionFailure({ status: "network" }, polish)).toMatch(/połączyć/);
    expect(appleDeletionNotice("popup", polish)).toMatch(/w osobnym oknie\. Dzięki temu/);
    expect(duplicateNotebookNameMessage(" Praca ", polish)).toMatch(/„Praca” już istnieje/);
  });

  it("formats sizes with a decimal comma", () => {
    expect(formatFileSize(1.2 * MB, "pl")).toBe("1,2 MB");
    expect(formatMegabytes(12.4 * MB, "pl")).toBe("12,4 MB");
    expect(formatMegabytes(1, "pl")).toBe("< 0,1 MB");
    expect(formatStorageUsage(12.4 * MB, 50 * MB, polish)).toBe(
      "Miejsce na pliki: zajęte 12,4 MB z 50 MB",
    );
    expect(formatStorageUsage(MB, null, polish)).toBe("Miejsce na pliki: zajęte 1 MB");
    expect(formatContentUsage(MB, 25 * MB, polish)).toBe("Notatki: zajęte 1 MB z 25 MB");
    expect(formatContentUsage(MB, null, polish)).toBe("Notatki: zajęte 1 MB");
    expect(storageFullMessage(null, null, polish)).toMatch(/^Brak miejsca na pliki/);
    expect(storageFullMessage(50 * MB, 50 * MB, polish)).toMatch(/50 MB z 50 MB/);
    expect(contentFullMessage(null, null, polish)).toMatch(/^Brak miejsca na notatki/);
    expect(contentFullMessage(25 * MB, 25 * MB, polish)).toMatch(/25 MB z 25 MB/);
  });

  it("writes attachment card sizes with a decimal comma", () => {
    const attachments = [{ filePath: "u/n/a.pdf", fileSize: 1.2 * MB }];
    expect(buildFileBlockSizeCss(attachments, "pl")).toContain('content: "1,2 MB"');
    expect(buildAttachmentSizeCss(attachments, "pl")).toContain('content: "1,2 MB"');
    expect(buildFileBlockSizeCss(attachments)).toContain('content: "1.2 MB"');
  });

  it("formats relative times", () => {
    const now = new Date("2026-04-24T12:00:00.000Z");
    const ago = (minutes: number) =>
      formatRelativeTime(now.getTime() - minutes * 60_000, { now, i18n: polish });
    expect(ago(0)).toBe("przed chwilą");
    expect(ago(5)).toBe("5 min temu");
    expect(ago(3 * 60)).toBe("3 godz. temu");
    expect(ago(24 * 60)).toBe("1 dzień temu");
    expect(ago(5 * 24 * 60)).toBe("5 dni temu");
    expect(ago(60 * 24 * 60)).toBe("23.02.2026");
  });
});
