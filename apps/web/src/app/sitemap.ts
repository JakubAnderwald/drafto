import type { MetadataRoute } from "next";
import { languageAlternates } from "@/lib/i18n/public-page-metadata";
import { publicPageAt } from "@/lib/i18n/public-pages";
import { INDEXED_PATHS, SITE_URL } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return INDEXED_PATHS.map((path) => {
    const address = publicPageAt(path);
    return {
      url: `${SITE_URL}${path}`,
      ...(address && { alternates: { languages: languageAlternates(address.page, SITE_URL) } }),
    };
  });
}
