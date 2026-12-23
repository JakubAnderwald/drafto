import { LOCALES, PRIVACY_POLICY_PATH, SUPPORT_PATH, type Locale } from "@drafto/shared";

export interface PublicPage {
  /** The page's address in each language. Polish slugs have no diacritics. */
  paths: Readonly<Record<Locale, string>>;
  /** The route file that renders it, in every language. */
  route: string;
}

/**
 * The public pages search engines index, each with one address per language. Middleware, links,
 * canonicals, `hreflang` and the sitemap all read this map. Other pages have a single address
 * and follow the visitor's language (docs/features/localization.md).
 */
export const PUBLIC_PAGES = {
  home: { paths: { en: "/", pl: "/pl" }, route: "/welcome" },
  signup: { paths: { en: "/signup", pl: "/pl/rejestracja" }, route: "/signup" },
  privacy: {
    paths: { en: PRIVACY_POLICY_PATH, pl: "/pl/polityka-prywatnosci" },
    route: PRIVACY_POLICY_PATH,
  },
  support: { paths: { en: SUPPORT_PATH, pl: "/pl/pomoc" }, route: SUPPORT_PATH },
  accountDelete: {
    paths: { en: "/account/delete", pl: "/pl/usun-konto" },
    route: "/account/delete",
  },
} as const satisfies Record<string, PublicPage>;

export type PublicPageId = keyof typeof PUBLIC_PAGES;

export const PUBLIC_PAGE_IDS = Object.keys(PUBLIC_PAGES) as PublicPageId[];

export function publicPath(page: PublicPageId, locale: Locale): string {
  return PUBLIC_PAGES[page].paths[locale];
}

export interface PublicPageAddress {
  page: PublicPageId;
  locale: Locale;
}

/** The public page an address belongs to, and the language of that address. */
export function publicPageAt(pathname: string): PublicPageAddress | null {
  for (const page of PUBLIC_PAGE_IDS) {
    for (const locale of LOCALES) {
      if (publicPath(page, locale) === pathname) return { page, locale };
    }
  }
  return null;
}

/**
 * The public page rendered at a path. It also knows the internal route, because during a server
 * render `usePathname()` can return the path middleware rewrote to.
 */
export function publicPageRenderedAt(pathname: string): PublicPageId | null {
  return (
    publicPageAt(pathname)?.page ??
    PUBLIC_PAGE_IDS.find((page) => PUBLIC_PAGES[page].route === pathname) ??
    null
  );
}
