import { describe, expect, it } from "vitest";
import {
  LOCALE_HEADER,
  languageCookie,
  languagePreference,
  readCookie,
  requestLocale,
  resolveLocale,
} from "@/lib/i18n/config";

const polishBrowser = "pl-PL,pl;q=0.9,en;q=0.8";

describe("resolveLocale", () => {
  it("follows the browser when nothing is chosen", () => {
    expect(resolveLocale({ cookies: null, acceptLanguage: polishBrowser })).toBe("pl");
    expect(resolveLocale({ cookies: null, acceptLanguage: "de" })).toBe("en");
  });

  it("is English without an Accept-Language header, as a crawler sends none", () => {
    expect(resolveLocale({ cookies: null, acceptLanguage: null })).toBe("en");
  });

  it("puts a chosen language above the browser's", () => {
    expect(resolveLocale({ cookies: "drafto_lang=en", acceptLanguage: polishBrowser })).toBe("en");
    expect(resolveLocale({ cookies: "a=b; drafto_lang=pl", acceptLanguage: "en" })).toBe("pl");
  });

  it("ignores a cookie value it doesn't know", () => {
    expect(resolveLocale({ cookies: "drafto_lang=xx", acceptLanguage: polishBrowser })).toBe("pl");
  });
});

describe("requestLocale", () => {
  it("puts the language of the address above the visitor's", () => {
    const headers = new Headers({ cookie: "drafto_lang=en", [LOCALE_HEADER]: "pl" });
    expect(requestLocale(headers)).toBe("pl");
  });

  it("uses the visitor's language when the address has none", () => {
    expect(requestLocale(new Headers({ "accept-language": polishBrowser }))).toBe("pl");
    expect(requestLocale(new Headers({ [LOCALE_HEADER]: "xx" }))).toBe("en");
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
