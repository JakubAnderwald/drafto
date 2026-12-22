import type { Locale } from "./locale";

/** The CLDR plural categories English and Polish use. */
export type PluralCategory = "one" | "few" | "many" | "other";

/**
 * A message with plural forms, chosen by its `count` parameter. English needs `one` and `other`.
 * Polish also needs `few` (2, 3, 4, 22…) and `many` (0, 5, 12…); its `other` is for fractions.
 */
export interface PluralMessage {
  readonly one: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

function polishCategory(count: number): PluralCategory {
  if (!Number.isInteger(count)) return "other";
  const absolute = Math.abs(count);
  if (absolute === 1) return "one";
  const lastDigit = absolute % 10;
  const lastTwoDigits = absolute % 100;
  const isTeen = lastTwoDigits >= 12 && lastTwoDigits <= 14;
  return lastDigit >= 2 && lastDigit <= 4 && !isTeen ? "few" : "many";
}

/**
 * The plural category of a count. Written out instead of `Intl.PluralRules`, which Hermes (the
 * JavaScript engine of the mobile and macOS apps) doesn't document support for.
 */
export function pluralCategory(locale: Locale, count: number): PluralCategory {
  if (locale === "pl") return polishCategory(count);
  return count === 1 ? "one" : "other";
}

export function selectPlural(locale: Locale, message: PluralMessage, count: number): string {
  return message[pluralCategory(locale, count)] ?? message.other;
}
