import type { Metadata } from "next";
import { LOCALES, type Locale } from "@drafto/shared";
import { publicPath, type PublicPageId } from "@/lib/i18n/public-pages";

const OPEN_GRAPH_LOCALES: Record<Locale, string> = { en: "en_US", pl: "pl_PL" };

export interface PublicPageCopy {
  title: string;
  description: string;
}

/** Both addresses of a public page by `hreflang`. Visitors in any other language get English. */
export function languageAlternates(
  page: PublicPageId,
  origin = "",
): Record<Locale | "x-default", string> {
  const address = (locale: Locale) => origin + publicPath(page, locale);
  return { en: address("en"), pl: address("pl"), "x-default": address("en") };
}

/**
 * The search and sharing tags of a public page in one language. The paths become absolute through
 * the root layout's `metadataBase`.
 */
export function publicPageMetadata(
  page: PublicPageId,
  locale: Locale,
  { title, description }: PublicPageCopy,
): Metadata {
  const url = publicPath(page, locale);
  return {
    title,
    description,
    alternates: { canonical: url, languages: languageAlternates(page) },
    openGraph: {
      type: "website",
      siteName: "Drafto",
      title,
      description,
      url,
      locale: OPEN_GRAPH_LOCALES[locale],
      alternateLocale: LOCALES.filter((other) => other !== locale).map(
        (other) => OPEN_GRAPH_LOCALES[other],
      ),
    },
  };
}
