/** The languages Drafto is translated into. English is the default and the fallback. */
export const LOCALES = ["en", "pl"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "en";

/** What a user can pick in Settings. `system` follows the browser or device. */
export const LANGUAGE_PREFERENCES = ["system", "en", "pl"] as const;
export type LanguagePreference = (typeof LANGUAGE_PREFERENCES)[number];

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value);
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return LANGUAGE_PREFERENCES.some((preference) => preference === value);
}

/** The supported language of a BCP 47 tag ("pl-PL" → "pl"), or null for any other language. */
export function localeFromTag(tag: string): Locale | null {
  const language = tag.trim().toLowerCase().split(/[-_]/)[0];
  return isLocale(language) ? language : null;
}

/** The first supported language in an ordered list of tags, e.g. `navigator.languages`. */
export function localeFromTags(tags: readonly string[]): Locale {
  for (const tag of tags) {
    const locale = localeFromTag(tag);
    if (locale) return locale;
  }
  return DEFAULT_LOCALE;
}

interface WeightedTag {
  tag: string;
  quality: number;
}

function parseWeightedTag(part: string): WeightedTag {
  const [tag, ...parameters] = part.split(";").map((piece) => piece.trim());
  const weight = parameters.find((parameter) => parameter.startsWith("q="));
  const quality = weight ? Number(weight.slice(2)) : 1;
  return { tag, quality: Number.isFinite(quality) ? quality : 0 };
}

/**
 * The supported language an `Accept-Language` header prefers. Languages Drafto doesn't have are
 * skipped, so "de, pl;q=0.8, en;q=0.5" reads as Polish. Without a header, or with none of our
 * languages in it, the answer is English.
 */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale {
  if (!header) return DEFAULT_LOCALE;
  const tags = header
    .split(",")
    .map(parseWeightedTag)
    .filter(({ tag, quality }) => tag !== "" && quality > 0)
    // Array.prototype.sort is stable, so equal weights keep the header's order.
    .sort((a, b) => b.quality - a.quality)
    .map(({ tag }) => tag);
  return localeFromTags(tags);
}

/**
 * The locale argument for `toLocaleDateString()` and friends. English passes `undefined`, so
 * dates keep the format of the user's own region (day first or month first).
 */
export function dateLocale(locale: Locale): string | undefined {
  return locale === "pl" ? "pl-PL" : undefined;
}

/** Puts the language's decimal separator into a number already formatted with a point. */
export function localizeDecimal(value: string, locale: Locale): string {
  return locale === "pl" ? value.replace(".", ",") : value;
}
