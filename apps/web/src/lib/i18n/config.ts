import {
  isLanguagePreference,
  isLocale,
  localeFromAcceptLanguage,
  type LanguagePreference,
  type Locale,
} from "@drafto/shared";

/**
 * Whether visitors get Polish. While it is `false`, the browser's language is ignored and the
 * Language setting is hidden, so everyone sees English. Only a hand-set `drafto_lang=pl` cookie
 * shows Polish, for testing (docs/features/localization.md).
 */
export const POLISH_ENABLED: boolean = false;

/** The language the user chose: `en` or `pl`. Without it the browser's language decides. */
export const LANGUAGE_COOKIE = "drafto_lang";
const LANGUAGE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** The value of one cookie in a `Cookie` header or `document.cookie`, or null. */
export function readCookie(cookies: string | null | undefined, name: string): string | null {
  for (const pair of (cookies ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator !== -1 && pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }
  return null;
}

/** What the user picked, as the Language setting shows it. */
export function languagePreference(cookies: string | null | undefined): LanguagePreference {
  const chosen = readCookie(cookies, LANGUAGE_COOKIE);
  return isLanguagePreference(chosen) ? chosen : "system";
}

export interface LocaleSources {
  /** The `Cookie` header, or `document.cookie`. */
  cookies: string | null | undefined;
  /** The `Accept-Language` header, or `navigator.languages` joined with commas. */
  acceptLanguage: string | null | undefined;
}

/** The language to render: the user's choice first, then the browser's language. */
export function resolveLocale(
  { cookies, acceptLanguage }: LocaleSources,
  polishEnabled: boolean = POLISH_ENABLED,
): Locale {
  const preference = languagePreference(cookies);
  if (isLocale(preference)) return preference;
  return polishEnabled ? localeFromAcceptLanguage(acceptLanguage) : "en";
}

/** The `document.cookie` assignment that stores a choice. `system` removes the cookie. */
export function languageCookie(preference: LanguagePreference, secure: boolean): string {
  const attributes = `Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
  return preference === "system"
    ? `${LANGUAGE_COOKIE}=; Max-Age=0; ${attributes}`
    : `${LANGUAGE_COOKIE}=${preference}; Max-Age=${LANGUAGE_COOKIE_MAX_AGE_SECONDS}; ${attributes}`;
}
