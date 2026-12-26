import {
  LOCALES,
  PRIVACY_POLICY_PATH,
  PUBLIC_PAGE_PATHS,
  SUPPORT_PATH,
  publicPath,
  type Locale,
  type PublicPageId,
} from "@drafto/shared";

export { publicPath, type PublicPageId };

export interface PublicPage {
  /** The page's address in each language. */
  paths: Readonly<Record<Locale, string>>;
  /** The route file that renders it, in every language. */
  route: string;
}

/**
 * The public pages search engines index, each with one address per language. Middleware, links,
 * canonicals, `hreflang` and the sitemap all read this map; the addresses are in
 * `packages/shared`, because the apps link to them too. Other pages have a single address
 * and follow the visitor's language (docs/features/localization.md).
 */
export const PUBLIC_PAGES: Readonly<Record<PublicPageId, PublicPage>> = {
  home: { paths: PUBLIC_PAGE_PATHS.home, route: "/welcome" },
  signup: { paths: PUBLIC_PAGE_PATHS.signup, route: "/signup" },
  privacy: { paths: PUBLIC_PAGE_PATHS.privacy, route: PRIVACY_POLICY_PATH },
  support: { paths: PUBLIC_PAGE_PATHS.support, route: SUPPORT_PATH },
  accountDelete: { paths: PUBLIC_PAGE_PATHS.accountDelete, route: "/account/delete" },
};

export const PUBLIC_PAGE_IDS = Object.keys(PUBLIC_PAGES) as PublicPageId[];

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
