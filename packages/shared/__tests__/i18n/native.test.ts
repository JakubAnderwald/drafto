import { describe, expect, it } from "vitest";
import { duplicateNotebookNameMessage, formatNoteCount, publicPageUrl } from "../../src";
import { englishNativeTranslator, nativeTranslator } from "../../src/i18n/native";

const polish = nativeTranslator("pl");

describe("nativeTranslator", () => {
  it("shows the apps' own texts and the shared ones", () => {
    expect(polish.t("native.settings.appearance")).toBe("Wygląd");
    expect(polish.t("settings.title")).toBe("Ustawienia");
    expect(englishNativeTranslator.t("native.settings.appearance")).toBe("Appearance");
    expect(englishNativeTranslator.t("settings.title")).toBe("Settings");
  });

  it("is the same object for a language every time", () => {
    expect(nativeTranslator("pl")).toBe(polish);
    expect(nativeTranslator("en")).toBe(englishNativeTranslator);
  });

  it.each([
    [1, "1 zmiana czeka na wysłanie"],
    [2, "2 zmiany czekają na wysłanie"],
    [5, "5 zmian czeka na wysłanie"],
    [22, "22 zmiany czekają na wysłanie"],
  ])("picks the Polish plural form for %i", (count, text) => {
    expect(polish.t("native.sync.pending", { count })).toBe(text);
  });

  it("keeps the placeholders in a template", () => {
    expect(polish.template("native.auth.resetLinkSent")).toContain("{email}");
    expect(englishNativeTranslator.template("native.sync.pending")).toBe("{count} pending changes");
  });

  it("works wherever a shared copy helper takes a translator", () => {
    expect(formatNoteCount(5, polish)).toBe("5 notatek");
    expect(duplicateNotebookNameMessage("Praca", polish)).toContain("„Praca”");
  });
});

describe("publicPageUrl", () => {
  it("points at the page's address in each language", () => {
    expect(publicPageUrl("privacy", "en")).toBe("https://drafto.eu/privacy");
    expect(publicPageUrl("privacy", "pl")).toBe("https://drafto.eu/pl/polityka-prywatnosci");
    expect(publicPageUrl("support", "pl")).toBe("https://drafto.eu/pl/pomoc");
  });
});
