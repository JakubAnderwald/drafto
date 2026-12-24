import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Metadata } from "next";
import { LOCALES } from "@drafto/shared";
import { metadata as authGroupMetadata } from "@/app/(auth)/layout";
import LoginLayout, { generateMetadata as loginGenerateMetadata } from "@/app/(auth)/login/layout";
import SignupLayout, {
  generateMetadata as signupGenerateMetadata,
} from "@/app/(auth)/signup/layout";
import { generateMetadata as privacyGenerateMetadata } from "@/app/privacy/page";
import { generateMetadata as supportGenerateMetadata } from "@/app/support/page";
import { generateMetadata as accountDeleteGenerateMetadata } from "@/app/account/delete/page";
import { generateMetadata as landingGenerateMetadata } from "@/app/welcome/page";
import { LOCALE_HEADER } from "@/lib/i18n/config";
import { PUBLIC_PAGES, PUBLIC_PAGE_IDS, type PublicPageId } from "@/lib/i18n/public-pages";
import { INDEXED_PATHS } from "@/lib/site";

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));

vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));

const loginMetadata = await loginGenerateMetadata();
const signupMetadata = await signupGenerateMetadata();

const GENERATE_METADATA: Record<PublicPageId, () => Promise<Metadata>> = {
  home: landingGenerateMetadata,
  signup: signupGenerateMetadata,
  privacy: privacyGenerateMetadata,
  support: supportGenerateMetadata,
  accountDelete: accountDeleteGenerateMetadata,
};

// Every address of a public page, with the metadata it renders. Middleware names the language of
// a Polish address in this header. The landing page lives at /welcome but answers at `/` and
// `/pl`, so those are its canonicals.
const INDEXED_PAGE_METADATA: Record<string, Metadata> = {};
for (const locale of LOCALES) {
  requestHeaders.current = new Headers({ [LOCALE_HEADER]: locale });
  for (const page of PUBLIC_PAGE_IDS) {
    INDEXED_PAGE_METADATA[PUBLIC_PAGES[page].paths[locale]] = await GENERATE_METADATA[page]();
  }
}
requestHeaders.current = new Headers();

// The root layout's `metadataBase`, which turns these paths into absolute apex URLs, is
// checked end to end in `e2e/seo.spec.ts`: importing the layout here would pull in next/font.
describe("SEO metadata", () => {
  it.each(Object.entries(INDEXED_PAGE_METADATA))(
    "%s declares itself as its canonical URL",
    (path, metadata) => {
      expect(metadata.alternates?.canonical).toBe(path);
    },
  );

  it("lists exactly the self-canonical pages in the sitemap", () => {
    expect([...INDEXED_PATHS].sort()).toEqual(Object.keys(INDEXED_PAGE_METADATA).sort());
  });

  it.each(PUBLIC_PAGE_IDS)("the two languages of %s name each other", (page) => {
    const { en, pl } = PUBLIC_PAGES[page].paths;
    for (const path of [en, pl]) {
      expect(INDEXED_PAGE_METADATA[path].alternates?.languages).toEqual({
        en,
        pl,
        "x-default": en,
      });
    }
  });

  it("describes each page in its own language to search engines and link previews", () => {
    const english = INDEXED_PAGE_METADATA["/support"];
    const polish = INDEXED_PAGE_METADATA["/pl/pomoc"];
    expect(english.title).toBe("Support — Drafto");
    expect(polish.title).toBe("Pomoc — Drafto");
    expect(polish.openGraph).toMatchObject({
      title: "Pomoc — Drafto",
      url: "/pl/pomoc",
      locale: "pl_PL",
      alternateLocale: ["en_US"],
    });
    const texts = Object.values(INDEXED_PAGE_METADATA).flatMap((m) => [m.title, m.description]);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it("keeps the auth group's utility pages out of search results by default", () => {
    expect(authGroupMetadata.robots).toEqual({ index: false, follow: true });
  });

  it("/signup opts back into indexing with its own title", () => {
    expect(signupMetadata.robots).toEqual({ index: true, follow: true });
    expect(signupMetadata.title).toBe("Sign up — Drafto");
  });

  it("titles the auth pages in Polish when Polish is chosen", async () => {
    requestHeaders.current = new Headers({ cookie: "drafto_lang=pl" });
    try {
      expect((await loginGenerateMetadata()).title).toBe("Logowanie — Drafto");
      expect((await signupGenerateMetadata()).title).toBe("Rejestracja — Drafto");
    } finally {
      requestHeaders.current = new Headers();
    }
  });

  // Google folded the thin login form into `/` despite its self-canonical (ADR-0059).
  it("/login keeps the auth group's noindex and declares no canonical", () => {
    expect(loginMetadata.title).toBe("Log in — Drafto");
    expect(loginMetadata.robots).toBeUndefined();
    expect(loginMetadata.alternates).toBeUndefined();
  });

  it.each([
    ["login", LoginLayout],
    ["signup", SignupLayout],
  ])("the metadata-only %s layout renders its page unchanged", (_name, Layout) => {
    render(
      <Layout>
        <p>page content</p>
      </Layout>,
    );

    expect(screen.getByText("page content")).toBeInTheDocument();
  });
});
