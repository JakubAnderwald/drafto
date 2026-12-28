import { describe, expect, it } from "vitest";
import { FILE_TOO_LARGE_MESSAGE, createTranslator, englishTranslator } from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { EXPORT_TOO_LARGE_MESSAGE, EXPORT_TOO_MANY_NOTES_MESSAGE } from "@/lib/api/export-types";
import { describeApiError } from "@/lib/i18n/api-error-copy";

const polish = createTranslator("pl", pl);

describe("describeApiError", () => {
  it("shows the API's own text in English", () => {
    expect(describeApiError({ error: "No fields to update" }, "Failed", englishTranslator)).toBe(
      "No fields to update",
    );
  });

  it("translates a text it knows", () => {
    expect(describeApiError({ error: "Note not found" }, "Nie udało się", polish)).toBe(
      "Nie znaleziono notatki",
    );
    expect(describeApiError({ error: FILE_TOO_LARGE_MESSAGE }, "Nie udało się", polish)).toBe(
      "Plik przekracza limit 50 MB",
    );
  });

  it("translates the export limits with their numbers", () => {
    expect(describeApiError({ error: EXPORT_TOO_MANY_NOTES_MESSAGE }, "x", polish)).toBe(
      "Jednorazowo można wyeksportować najwyżej 1000 notatek. Wybierz mniej notatników.",
    );
    expect(describeApiError({ error: EXPORT_TOO_LARGE_MESSAGE }, "x", polish)).toMatch(/200 MB/);
  });

  it.each([[{ error: "No fields to update" }], [{ error: "toString" }]])(
    "says what failed for %o, which has no translation",
    (body) => {
      expect(describeApiError(body, "Nie udało się", polish)).toBe("Nie udało się");
    },
  );

  it.each([[null], ["text"], [{}], [{ error: "" }], [{ error: 5 }]])(
    "uses the fallback for the body %o",
    (body) => {
      expect(describeApiError(body, "Failed", englishTranslator)).toBe("Failed");
    },
  );
});
