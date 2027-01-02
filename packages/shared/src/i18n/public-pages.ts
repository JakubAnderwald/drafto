import { PRIVACY_POLICY_PATH, SUPPORT_PATH } from "../constants";
import { DRAFTO_WEB_ORIGIN } from "../web-origin";
import type { Locale } from "./locale";

/** The public drafto.eu pages' address in each language. Polish slugs have no diacritics. */
export const PUBLIC_PAGE_PATHS = {
  home: { en: "/", pl: "/pl" },
  signup: { en: "/signup", pl: "/pl/rejestracja" },
  privacy: { en: PRIVACY_POLICY_PATH, pl: "/pl/polityka-prywatnosci" },
  support: { en: SUPPORT_PATH, pl: "/pl/pomoc" },
  accountDelete: { en: "/account/delete", pl: "/pl/usun-konto" },
} as const satisfies Record<string, Readonly<Record<Locale, string>>>;

export type PublicPageId = keyof typeof PUBLIC_PAGE_PATHS;

export function publicPath(page: PublicPageId, locale: Locale): string {
  return PUBLIC_PAGE_PATHS[page][locale];
}

/** The page's full production address, for links from the apps. */
export function publicPageUrl(page: PublicPageId, locale: Locale): string {
  return `${DRAFTO_WEB_ORIGIN}${publicPath(page, locale)}`;
}
