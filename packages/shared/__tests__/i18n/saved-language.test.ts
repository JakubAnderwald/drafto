import { describe, expect, it } from "vitest";
import { hasSavedLanguage, savedLanguage, savedLanguageData } from "../../src";

describe("the saved language", () => {
  it("is read from Drafto's own key, never from the one Google fills", () => {
    expect(savedLanguage({ drafto_lang: "pl" })).toBe("pl");
    expect(savedLanguage({ locale: "pl" })).toBe("en");
    expect(hasSavedLanguage({ locale: "pl" })).toBe(false);
  });

  it("is stored under the key the email templates read", () => {
    expect(savedLanguageData("pl")).toEqual({ drafto_lang: "pl" });
  });

  it("is English for a missing or unknown value", () => {
    for (const metadata of [undefined, null, {}, { drafto_lang: 5 }, { drafto_lang: "de" }]) {
      expect(savedLanguage(metadata)).toBe("en");
      expect(hasSavedLanguage(metadata)).toBe(false);
    }
  });
});
