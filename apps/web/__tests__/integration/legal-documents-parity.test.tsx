import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import DeletePage from "@/app/account/delete/page";
import { DeleteAccountEn } from "@/app/account/delete/delete-en";
import { DeleteAccountPl } from "@/app/account/delete/delete-pl";
import PrivacyPage from "@/app/privacy/page";
import { PolicyEn } from "@/app/privacy/policy-en";
import { PolicyPl } from "@/app/privacy/policy-pl";
import SupportPage from "@/app/support/page";
import { SupportEn } from "@/app/support/support-en";
import { SupportPl } from "@/app/support/support-pl";
import { LOCALE_HEADER } from "@/lib/i18n/config";
import { publicPageAt } from "@/lib/i18n/public-pages";

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/privacy",
  useRouter: () => ({ refresh: vi.fn() }),
}));

// The parts a change to one language must also make in the other. Inline tags (strong, a) can
// differ with the grammar, so links are compared as a set of targets.
const STRUCTURE = "h1, h2, h3, h4, p, ul, ol, li, table, tr, th, td, address, section, footer";

/** A link's target without its language: a public page's name, or the address itself. */
function target(href: string): string {
  const [path, hash] = href.split("#");
  const page = publicPageAt(path)?.page ?? path;
  return hash === undefined ? page : `${page}#${hash}`;
}

function outline(document: ReactElement) {
  const { container, unmount } = render(document);
  const select = (selector: string) => [...container.querySelectorAll(selector)];
  const hrefs = select("a[href]").map((link) => link.getAttribute("href")!);
  const result = {
    structure: select(STRUCTURE).map((element) => element.tagName),
    // Without the ids React generates.
    ids: select("[id]")
      .map((element) => element.id)
      .filter((id) => !id.startsWith("_r_")),
    links: [...new Set(hrefs.map(target))].sort(),
    locales: new Set(hrefs.map((href) => publicPageAt(href.split("#")[0])?.locale)),
    text: container.textContent ?? "",
  };
  unmount();
  return result;
}

describe.each([
  ["privacy policy", <PolicyEn key="en" />, <PolicyPl key="pl" />],
  ["support page", <SupportEn key="en" />, <SupportPl key="pl" />],
  ["account deletion page", <DeleteAccountEn key="en" />, <DeleteAccountPl key="pl" />],
])("the %s", (_name, english, polish) => {
  const en = outline(english);
  const pl = outline(polish);

  it("has the same headings, paragraphs, lists, tables and section ids in both languages", () => {
    expect(pl.structure).toEqual(en.structure);
    expect(pl.ids).toEqual(en.ids);
  });

  it("links the same pages, each in its own language", () => {
    expect(pl.links).toEqual(en.links);
    expect(en.locales).not.toContain("pl");
    expect(pl.locales).not.toContain("en");
  });

  it("states the same numbers", () => {
    // Days, months, sizes, limits and GDPR articles. Dates and section numbers follow the grammar.
    // English groups thousands with a comma, Polish doesn't.
    const numbers = (text: string) =>
      [...new Set(text.replace(/(\d),(\d{3})/g, "$1$2").match(/\d+/g))].sort();
    expect(numbers(pl.text)).toEqual(numbers(en.text));
  });
});

describe("the pages", () => {
  it.each([
    [PrivacyPage, "Privacy Policy", "Polityka prywatności"],
    [SupportPage, "Support", "Pomoc"],
    [DeletePage, "Delete your account", "Usuwanie konta"],
  ])("show the document in the language of the address", async (Page, english, polish) => {
    for (const [locale, heading] of [
      ["en", english],
      ["pl", polish],
    ]) {
      requestHeaders.current = new Headers({ [LOCALE_HEADER]: locale });
      const { unmount } = render(await Page());
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(heading);
      expect(screen.getByTestId("language-switcher")).toBeInTheDocument();
      unmount();
    }
  });

  it("dates the policy in its language", () => {
    expect(outline(<PolicyEn />).text).toContain(
      "Effective date: March 8, 2026 · Last updated: December 23, 2026",
    );
    expect(outline(<PolicyPl />).text).toContain(
      "Obowiązuje od: 8 marca 2026 · Ostatnia aktualizacja: 23 grudnia 2026",
    );
  });
});
