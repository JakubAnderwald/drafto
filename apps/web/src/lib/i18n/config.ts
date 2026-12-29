import {
  isLanguagePreference,
  isLocale,
  localeFromAcceptLanguage,
  type LanguagePreference,
  type Locale,
} from "@drafto/shared";

/** The language the user chose: `en` or `pl`. Without it the browser's language decides. */
export const LANGUAGE_COOKIE = "drafto_lang";

/**
 * The request header in which middleware tells the page the language of its address, for the
 * public pages with an address per language (`public-pages.ts`). A client's own copy is dropped.
 */
export const LOCALE_HEADER = "x-drafto-locale";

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
export function resolveLocale({ cookies, acceptLanguage }: LocaleSources): Locale {
  const preference = languagePreference(cookies);
  return isLocale(preference) ? preference : localeFromAcceptLanguage(acceptLanguage);
}

/** The language the visitor prefers, from a request's headers. */
export function preferredLocale(requestHeaders: Headers): Locale {
  return resolveLocale({
    cookies: requestHeaders.get("cookie"),
    acceptLanguage: requestHeaders.get("accept-language"),
  });
}

/**
 * The language to answer a request in: the one its address belongs to (a Polish public page is
 * Polish for everyone), then the visitor's preference.
 */
export function requestLocale(requestHeaders: Headers): Locale {
  const addressed = requestHeaders.get(LOCALE_HEADER);
  return isLocale(addressed) ? addressed : preferredLocale(requestHeaders);
}

/** The `document.cookie` assignment that stores a choice. `system` removes the cookie. */
export function languageCookie(preference: LanguagePreference, secure: boolean): string {
  const attributes = `Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
  return preference === "system"
    ? `${LANGUAGE_COOKIE}=; Max-Age=0; ${attributes}`
    : `${LANGUAGE_COOKIE}=${preference}; Max-Age=${LANGUAGE_COOKIE_MAX_AGE_SECONDS}; ${attributes}`;
}
