import { publicPath, PUBLIC_PAGE_IDS } from "@/lib/i18n/public-pages";

// The canonical public origin. Canonical links, robots.txt and the sitemap always point here,
// even when rendered on localhost or a Vercel preview, so search engines index only the apex
// host. `www.drafto.eu` redirects to it (308) in the Vercel domain settings, not in code.
export const SITE_URL = "https://drafto.eu";

// The addresses search engines should index, listed in the sitemap: every public page, in
// English and then in Polish. Each one declares itself as its canonical URL. `/` is the landing
// page that middleware serves to signed-out visitors, crawlers included; signed-in users get the
// app there. `/login` is noindex and stays out (ADR-0059): a noindex URL in the sitemap is a
// Search Console error.
export const INDEXED_PATHS: readonly string[] = [
  ...PUBLIC_PAGE_IDS.map((page) => publicPath(page, "en")),
  ...PUBLIC_PAGE_IDS.map((page) => publicPath(page, "pl")),
];
