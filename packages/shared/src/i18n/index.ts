// The Polish messages are not exported here: `@drafto/shared` is in every client bundle, and an
// app loads a language's messages only when it needs them (`@drafto/shared/i18n/messages/pl/index`).
export {
  DEFAULT_LOCALE,
  LANGUAGE_PREFERENCES,
  LOCALES,
  dateLocale,
  isLanguagePreference,
  isLocale,
  localeFromAcceptLanguage,
  localeFromTag,
  localeFromTags,
  localizeDecimal,
} from "./locale";
export type { LanguagePreference, Locale } from "./locale";
export { pluralCategory } from "./plural";
export type { PluralCategory, PluralMessage } from "./plural";
export { createTranslator, englishTranslator } from "./translator";
export type { MessageParam, MessageParams, PlainMessageKey, Translator } from "./translator";
export type { MessageKey, Messages } from "./messages/en";
