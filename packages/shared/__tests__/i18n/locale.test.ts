import { describe, expect, it } from "vitest";
import {
  dateLocale,
  isLanguagePreference,
  localeFromAcceptLanguage,
  localeFromTag,
  localeFromTags,
} from "../../src";

describe("localeFromTag", () => {
  it.each([
    ["pl", "pl"],
    ["pl-PL", "pl"],
    ["PL_pl", "pl"],
    ["en-GB", "en"],
    ["de", null],
    ["plx", null],
    ["", null],
  ])("%s → %s", (tag, locale) => {
    expect(localeFromTag(tag)).toBe(locale);
  });
});

describe("localeFromTags", () => {
  it("takes the first language Drafto has", () => {
    expect(localeFromTags(["de-DE", "pl-PL", "en-US"])).toBe("pl");
    expect(localeFromTags(["en-US", "pl-PL"])).toBe("en");
  });

  it("falls back to English", () => {
    expect(localeFromTags([])).toBe("en");
    expect(localeFromTags(["de", "fr"])).toBe("en");
  });
});

describe("localeFromAcceptLanguage", () => {
  it.each([
    ["pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7", "pl"],
    ["en-US,en;q=0.9,pl;q=0.8", "en"],
    ["en;q=0.5, pl;q=0.9", "pl"],
    ["de, pl;q=0.8, en;q=0.5", "pl"],
    ["pl;q=0, en;q=0.1", "en"],
    ["pl;q=abc", "en"],
    ["de-DE,de;q=0.9", "en"],
    ["*", "en"],
    ["", "en"],
    [null, "en"],
    [undefined, "en"],
  ])("%s → %s", (header, locale) => {
    expect(localeFromAcceptLanguage(header)).toBe(locale);
  });
});

it("English dates keep the user's own regional format", () => {
  expect(dateLocale("en")).toBeUndefined();
  expect(dateLocale("pl")).toBe("pl-PL");
});

it("isLanguagePreference accepts only the three choices", () => {
  expect(["system", "en", "pl"].every(isLanguagePreference)).toBe(true);
  expect(isLanguagePreference("de")).toBe(false);
  expect(isLanguagePreference(null)).toBe(false);
});
