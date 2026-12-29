import * as SecureStore from "expo-secure-store";
import { act, renderHook } from "@testing-library/react-native";

import { LanguageProvider, useLanguage } from "@/providers/language-provider";
import { setDeviceLanguages } from "../helpers/test-utils";

const getItem = jest.mocked(SecureStore.getItem);
const setItem = jest.mocked(SecureStore.setItem);

const renderLanguage = () => renderHook(() => useLanguage(), { wrapper: LanguageProvider });

describe("LanguageProvider", () => {
  beforeEach(() => {
    setItem.mockReset();
    getItem.mockReset().mockReturnValue(null);
    setDeviceLanguages("en-US");
  });
  afterAll(() => setDeviceLanguages("en-US"));

  it.each([
    [["pl-PL"], "pl"],
    [["pl-DE", "de-DE"], "pl"],
    [["de-DE", "pl-PL", "en-GB"], "pl"],
    [["en-GB", "pl-PL"], "en"],
    [["fr-FR"], "en"],
    [[], "en"],
  ])("follows a device set to %j", (tags, locale) => {
    setDeviceLanguages(...tags);
    expect(renderLanguage().result.current.translator.locale).toBe(locale);
  });

  it("prefers the stored choice, already on the first render", () => {
    setDeviceLanguages("pl-PL");
    getItem.mockReturnValue("en");
    const seen: string[] = [];
    renderHook(() => seen.push(useLanguage().translator.locale), { wrapper: LanguageProvider });
    expect(new Set(seen)).toEqual(new Set(["en"]));
  });

  it.each(["de", "", "null"])("ignores an unknown stored value: %j", (stored) => {
    getItem.mockReturnValue(stored);
    expect(renderLanguage().result.current.preference).toBe("system");
  });

  it("follows the device when the choice can't be read", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    setDeviceLanguages("pl-PL");
    getItem.mockImplementation(() => {
      throw new Error("keychain locked");
    });
    const { result } = renderLanguage();
    expect(result.current).toMatchObject({ preference: "system", translator: { locale: "pl" } });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("applies a choice at once and stores it", () => {
    const { result } = renderLanguage();
    let locale: string | undefined;
    act(() => {
      locale = result.current.setPreference("pl");
    });
    expect(locale).toBe("pl");
    expect(result.current.translator.t("settings.title")).toBe("Ustawienia");
    expect(setItem).toHaveBeenCalledWith("drafto_language_preference", "pl");
  });

  it("applies a choice that couldn't be stored", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    setItem.mockImplementation(() => {
      throw new Error("full");
    });
    const { result } = renderLanguage();
    act(() => void result.current.setPreference("pl"));
    expect(result.current.translator.locale).toBe("pl");
    warn.mockRestore();
  });

  it("follows a device language changed while running, only on the system choice", () => {
    const { result, rerender } = renderLanguage();
    setDeviceLanguages("pl-PL");
    rerender({});
    expect(result.current.translator.locale).toBe("pl");

    act(() => void result.current.setPreference("en"));
    expect(result.current.translator.locale).toBe("en");
  });

  it("keeps the same translator while the language stays", () => {
    const { result, rerender } = renderLanguage();
    const before = result.current;
    rerender({});
    expect(result.current).toBe(before);
  });
});
