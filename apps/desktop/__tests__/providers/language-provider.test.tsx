import { Settings } from "react-native";
import { act, renderHook } from "@testing-library/react-native";

import { LanguageProvider, useLanguage } from "@/providers/language-provider";
import { setMacLanguages } from "../helpers/test-utils";

const CHOICE = "drafto_language_preference";
const renderLanguage = () => renderHook(() => useLanguage(), { wrapper: LanguageProvider });

describe("LanguageProvider", () => {
  it.each([
    [["pl-PL"], "pl"],
    [["pl"], "pl"],
    [["pl-DE", "de-DE"], "pl"],
    [["de-DE", "pl-PL", "en-GB"], "pl"],
    [["en-GB", "pl-PL"], "en"],
    [["fr-FR"], "en"],
    [[], "en"],
  ])("follows a Mac set to %j", (tags, locale) => {
    setMacLanguages(...tags);
    expect(renderLanguage().result.current.translator.locale).toBe(locale);
  });

  it.each([undefined, "pl", [1, null]])("is English when the Mac's languages read %j", (value) => {
    Settings.set({ AppleLanguages: value });
    expect(renderLanguage().result.current.translator.locale).toBe("en");
  });

  it("prefers the stored choice, already on the first render", () => {
    setMacLanguages("pl-PL");
    Settings.set({ [CHOICE]: "en" });
    const seen: string[] = [];
    renderHook(() => seen.push(useLanguage().translator.locale), { wrapper: LanguageProvider });
    expect(new Set(seen)).toEqual(new Set(["en"]));
  });

  it.each(["de", "", 1])("ignores an unknown stored value: %j", (stored) => {
    Settings.set({ [CHOICE]: stored });
    expect(renderLanguage().result.current.preference).toBe("system");
  });

  it("applies a choice at once and keeps it for the next launch", () => {
    const { result, unmount } = renderLanguage();
    let locale: string | undefined;
    act(() => {
      locale = result.current.setPreference("pl");
    });
    expect(locale).toBe("pl");
    expect(result.current.translator.t("trash.title")).toBe("Kosz");

    unmount();
    expect(renderLanguage().result.current).toMatchObject({
      preference: "pl",
      translator: { locale: "pl" },
    });
  });

  it("returns to the Mac's language on the system choice", () => {
    setMacLanguages("pl-PL");
    Settings.set({ [CHOICE]: "en" });
    const { result } = renderLanguage();
    act(() => void result.current.setPreference("system"));
    expect(result.current.translator.locale).toBe("pl");
  });

  it("keeps the same translator while the language stays", () => {
    const { result, rerender } = renderLanguage();
    const before = result.current;
    rerender({});
    expect(result.current).toBe(before);
  });
});
