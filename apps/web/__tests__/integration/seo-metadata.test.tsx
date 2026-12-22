import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Metadata } from "next";
import { metadata as authGroupMetadata } from "@/app/(auth)/layout";
import LoginLayout, { generateMetadata as loginGenerateMetadata } from "@/app/(auth)/login/layout";
import SignupLayout, {
  generateMetadata as signupGenerateMetadata,
} from "@/app/(auth)/signup/layout";
import { metadata as privacyMetadata } from "@/app/privacy/page";
import { metadata as supportMetadata } from "@/app/support/page";
import { metadata as accountDeleteMetadata } from "@/app/account/delete/page";
import { metadata as landingMetadata } from "@/app/welcome/page";
import { INDEXED_PATHS } from "@/lib/site";

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));

vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));

const loginMetadata = await loginGenerateMetadata();
const signupMetadata = await signupGenerateMetadata();

// The landing page lives at /welcome but only answers at `/` (middleware rewrites signed-out
// `/` to it and redirects /welcome to `/`), so `/` is its canonical.
const INDEXED_PAGE_METADATA: Record<string, Metadata> = {
  "/": landingMetadata,
  "/signup": signupMetadata,
  "/privacy": privacyMetadata,
  "/support": supportMetadata,
  "/account/delete": accountDeleteMetadata,
};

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
