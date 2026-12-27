import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { englishTranslator } from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import WelcomePage from "@/app/welcome/page";
import { LanguageProvider } from "@/components/i18n/language-provider";
import { FeatureList, LANDING_FEATURES } from "@/components/landing/feature-list";
import { APP_STORE_URL, GOOGLE_PLAY_URL } from "@/lib/store-links";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ refresh: vi.fn() }),
}));

describe("Landing page", () => {
  it("says what Drafto is", () => {
    render(<WelcomePage />);

    expect(screen.getByRole("heading", { level: 1, name: "Drafto" })).toBeInTheDocument();
    expect(
      screen.getByText(/note-taking app for the web, iPhone, iPad, Android and Mac/),
    ).toBeInTheDocument();
  });

  it("leads to sign-up and login, and no longer says new accounts need approval", () => {
    render(<WelcomePage />);

    expect(screen.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", "/signup");
    expect(screen.getByRole("link", { name: "Log in" })).toHaveAttribute("href", "/login");
    expect(screen.queryByText(/approved by hand/)).not.toBeInTheDocument();
  });

  it("shows the store badges in the hero", () => {
    render(<WelcomePage />);

    const badges = screen.getByRole("list", { name: "Get the app" });
    // The hero's <header> sits inside <main>, so it has no banner role: find it by tag.
    expect(badges.closest("header")).toHaveTextContent("Your notes, beautifully organized");
    expect(
      within(badges).getByRole("link", { name: "Download Drafto on the App Store" }),
    ).toHaveAttribute("href", APP_STORE_URL);
    expect(
      within(badges).getByRole("link", { name: "Download Drafto on the Mac App Store" }),
    ).toHaveAttribute("href", APP_STORE_URL);
    expect(within(badges).getByRole("link", { name: "Get Drafto on Google Play" })).toHaveAttribute(
      "href",
      GOOGLE_PLAY_URL,
    );
  });

  it("lists every feature", () => {
    render(<WelcomePage />);

    const features = screen.getByRole("region", { name: "What Drafto does" });
    for (const feature of LANDING_FEATURES) {
      expect(
        within(features).getByRole("heading", {
          level: 3,
          name: englishTranslator.t(feature.titleKey),
        }),
      ).toBeInTheDocument();
    }
  });

  it("links the privacy policy and support page", () => {
    render(<WelcomePage />);

    const legal = screen.getByRole("navigation", { name: "Legal" });
    expect(within(legal).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/privacy",
    );
    expect(within(legal).getByRole("link", { name: "Support" })).toHaveAttribute(
      "href",
      "/support",
    );
  });
});

describe("Landing page in Polish", () => {
  it("is Polish throughout and links the Polish pages", () => {
    render(
      <LanguageProvider locale="pl" messages={pl} preference="system">
        <WelcomePage />
      </LanguageProvider>,
    );

    expect(screen.getByText("Twoje notatki, pięknie uporządkowane")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Co potrafi Drafto" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pobierz Drafto z App Store" })).toBeInTheDocument();
    const hrefOf = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
    expect(hrefOf("Zarejestruj się")).toBe("/pl/rejestracja");
    expect(hrefOf("Polityka prywatności")).toBe("/pl/polityka-prywatnosci");
    expect(hrefOf("Pomoc")).toBe("/pl/pomoc");
    // Login has one address for every language.
    expect(hrefOf("Zaloguj się")).toBe("/login");
  });
});

describe("FeatureList", () => {
  it("renders the features it is given", () => {
    render(
      <FeatureList
        features={[{ titleKey: "landing.syncTitle", descriptionKey: "landing.editor" }]}
      />,
    );

    expect(
      screen.getByRole("heading", { level: 3, name: englishTranslator.t("landing.syncTitle") }),
    ).toBeInTheDocument();
    expect(screen.getByText(englishTranslator.t("landing.editor"))).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });
});
