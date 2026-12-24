import { DEFAULT_LOCALE, isLocale, type Locale } from "@drafto/shared";

/**
 * The key in Supabase user metadata that holds the language of the account's emails. Not `locale`:
 * Supabase copies a provider's claims into the same metadata on every OAuth sign-in, and Google
 * can send a `locale` of its own. `supabase/templates/*.html` and the subjects in
 * `supabase/config.toml` read this key.
 */
export const SAVED_LANGUAGE_KEY = "drafto_lang";

type UserMetadata = Readonly<Record<string, unknown>> | null | undefined;

/** What to store in user metadata: `signUp({ options: { data } })`, `updateUser({ data })`. */
export function savedLanguageData(locale: Locale): Record<typeof SAVED_LANGUAGE_KEY, Locale> {
  return { [SAVED_LANGUAGE_KEY]: locale };
}

export function hasSavedLanguage(metadata: UserMetadata): boolean {
  return isLocale(metadata?.[SAVED_LANGUAGE_KEY]);
}

/** The language to write to a user in. English when none is saved. */
export function savedLanguage(metadata: UserMetadata): Locale {
  const saved = metadata?.[SAVED_LANGUAGE_KEY];
  return isLocale(saved) ? saved : DEFAULT_LOCALE;
}
