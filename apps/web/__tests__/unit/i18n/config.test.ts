import { describe, expect, it } from "vitest";
import {
  POLISH_ENABLED,
  languageCookie,
  languagePreference,
  readCookie,
  resolveLocale,
} from "@/lib/i18n/config";

describe("resolveLocale", () => {
  const polishBrowser = "pl-PL,pl;q=0.9,en;q=0.8";

  it("is switched off for visitors until the public pages are translated (#1034)", () => {
    expect(POLISH_ENABLED).toBe(false);
    expect(resolveLocale({ cookies: null, acceptLanguage: polishBrowser })).toBe("en");
  });

  it("shows Polish for the test cookie even while switched off", () => {
    expect(resolveLocale({ cookies: "a=b; drafto_lang=pl", acceptLanguage: "en" }, false)).toBe(
      "pl",
    );
  });

  it("follows the browser once switched on, and a chosen language wins over it", () => {
    expect(resolveLocale({ cookies: null, acceptLanguage: polishBrowser }, true)).toBe("pl");
    expect(resolveLocale({ cookies: null, acceptLanguage: "de" }, true)).toBe("en");
    expect(resolveLocale({ cookies: "drafto_lang=en", acceptLanguage: polishBrowser }, true)).toBe(
      "en",
    );
  });

  it("ignores a cookie value it doesn't know", () => {
    expect(resolveLocale({ cookies: "drafto_lang=xx", acceptLanguage: polishBrowser }, true)).toBe(
      "pl",
    );
  });
});

describe("language cookie", () => {
  it("reads one cookie by its exact name", () => {
    expect(readCookie("xdrafto_lang=en; drafto_lang=pl", "drafto_lang")).toBe("pl");
    expect(readCookie("flag; other=1", "drafto_lang")).toBeNull();
    expect(readCookie(undefined, "drafto_lang")).toBeNull();
  });

  it("reads the choice, with the system default when there is none", () => {
    expect(languagePreference("drafto_lang=pl")).toBe("pl");
    expect(languagePreference("drafto_lang=")).toBe("system");
    expect(languagePreference(null)).toBe("system");
  });

  it("stores a choice for a year and removes it for the system default", () => {
    expect(languageCookie("pl", true)).toBe(
      "drafto_lang=pl; Max-Age=31536000; Path=/; SameSite=Lax; Secure",
    );
    expect(languageCookie("system", false)).toBe("drafto_lang=; Max-Age=0; Path=/; SameSite=Lax");
  });
});
