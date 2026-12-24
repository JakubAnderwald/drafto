import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";

describe("robots.txt", () => {
  it("allows crawling the site except the API", () => {
    expect(robots().rules).toEqual({ userAgent: "*", allow: "/", disallow: "/api/" });
  });

  it("points crawlers at the sitemap on the apex host", () => {
    expect(robots().sitemap).toBe("https://drafto.eu/sitemap.xml");
  });
});

describe("sitemap.xml", () => {
  const urls = sitemap().map((entry) => entry.url);

  it("lists the public pages as absolute apex URLs, starting with the landing page", () => {
    expect(urls).toEqual([
      "https://drafto.eu/",
      // No /login: it is noindex (ADR-0059).
      "https://drafto.eu/signup",
      "https://drafto.eu/privacy",
      "https://drafto.eu/support",
      "https://drafto.eu/account/delete",
      "https://drafto.eu/pl",
      "https://drafto.eu/pl/rejestracja",
      "https://drafto.eu/pl/polityka-prywatnosci",
      "https://drafto.eu/pl/pomoc",
      "https://drafto.eu/pl/usun-konto",
    ]);
  });

  it("names both languages of a page in each of its entries", () => {
    // Search engines ignore hreflang unless both versions name each other.
    for (const url of ["https://drafto.eu/support", "https://drafto.eu/pl/pomoc"]) {
      const entry = sitemap().find((candidate) => candidate.url === url);
      expect(entry?.alternates?.languages).toEqual({
        en: "https://drafto.eu/support",
        pl: "https://drafto.eu/pl/pomoc",
        "x-default": "https://drafto.eu/support",
      });
    }
  });

  it("never lists the landing page's internal route, which redirects to /", () => {
    expect(urls).not.toContain("https://drafto.eu/welcome");
  });
});
