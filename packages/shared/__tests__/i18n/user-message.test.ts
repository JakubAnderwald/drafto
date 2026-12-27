import { describe, expect, it } from "vitest";

import { englishNativeTranslator, nativeTranslator } from "../../src/i18n/native";
import { LocalizedError, errorText, userMessageText } from "../../src/i18n/user-message";

const polish = nativeTranslator("pl");

describe("user messages", () => {
  it("shows someone else's English words to English readers only", () => {
    const message = { key: "native.auth.resetLinkFailed", detail: "code expired" } as const;
    expect(userMessageText(message, englishNativeTranslator)).toBe("code expired");
    expect(userMessageText(message, polish)).toBe(
      "Nie udało się otworzyć tego linku do resetowania hasła.",
    );
  });

  it("shows Drafto's own errors in the reader's language", () => {
    const error = new LocalizedError(({ t }) => t("errors.fileTooLarge", { limit: 50 }));
    expect(error.message).toBe("File size exceeds 50MB limit");
    expect(errorText(error, "native.attachment.failed", polish)).toContain("50");
    expect(errorText(error, "native.attachment.failed", polish)).not.toBe(error.message);
  });

  it("falls back for an error without a message, and for any raw one in Polish", () => {
    const fallback = "native.notes.createFailed";
    expect(errorText("odd", fallback, englishNativeTranslator)).toBe("Failed to create note");
    expect(errorText(new Error("disk full"), fallback, englishNativeTranslator)).toBe("disk full");
    expect(errorText(new Error("disk full"), fallback, polish)).toBe(
      "Nie udało się utworzyć notatki",
    );
  });
});
