import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { DeleteAccountEn } from "@/app/account/delete/delete-en";
import { generateMetadata } from "@/app/account/delete/page";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

describe("Account deletion page (/account/delete)", () => {
  it("has a descriptive page title", async () => {
    expect((await generateMetadata()).title).toBe("Delete your account — Drafto");
  });

  it("renders the page heading and every section", () => {
    render(<DeleteAccountEn />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Delete your account");
    for (const name of [
      "Delete your account in the app",
      "What is deleted",
      "What may be kept",
      "If you use Sign in with Apple",
      "No longer have the app, or can't sign in?",
    ]) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument();
    }
  });

  it("explains the in-app steps for every platform", () => {
    render(<DeleteAccountEn />);

    for (const name of ["Web (drafto.eu)", "iPhone, iPad and Android", "Mac"]) {
      const heading = screen.getByRole("heading", { level: 3, name });
      const steps = heading.nextElementSibling as HTMLElement;
      expect(steps.tagName).toBe("OL");
      expect(steps).toHaveTextContent("Delete account");
      expect(steps).toHaveTextContent("DELETE");
    }
    // On the Mac, account actions sit behind the sidebar's ⋯ app menu.
    const macSteps = screen.getByRole("heading", { level: 3, name: "Mac" })
      .nextElementSibling as HTMLElement;
    expect(macSteps).toHaveTextContent(/⋯.*Choose Delete account\./);
    expect(macSteps).not.toHaveTextContent(/Sign out/);
    expect(screen.getByText(/needs an internet connection/)).toBeInTheDocument();
    expect(screen.getByText(/immediate and permanent/)).toBeInTheDocument();
  });

  it("lists everything that is deleted", () => {
    render(<DeleteAccountEn />);

    const list = screen.getByRole("heading", { level: 2, name: "What is deleted" })
      .nextElementSibling as HTMLElement;
    const items = within(list)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toEqual([
      expect.stringMatching(/account/),
      expect.stringMatching(/notebooks/),
      expect.stringMatching(/notes/),
      expect.stringMatching(/attachments/),
      expect.stringMatching(/API keys/),
      // usage_daily cascades on account deletion (ADR 0088).
      expect.stringMatching(/days you used Drafto/),
    ]);
  });

  it("states what may be kept, per the privacy policy", () => {
    render(<DeleteAccountEn />);

    const kept = screen.getByRole("heading", { level: 2, name: "What may be kept" })
      .nextElementSibling as HTMLElement;
    // Mirrors the privacy policy's retention section; there is no analytics data to keep.
    expect(kept).toHaveTextContent(/error reports in Sentry/);
    expect(kept).toHaveTextContent(/GitHub issues filed from your support emails/);
    // An app whose session ends because the account is gone keeps its copy, so the advice is
    // to sign out first, or uninstall afterwards.
    expect(kept).toHaveTextContent(
      /Before you delete your account, sign out of Drafto on your other devices to erase their local copies/,
    );
    expect(kept).toHaveTextContent(/if you have already deleted it, uninstall the app there/);
    expect(kept).not.toHaveTextContent(/analytics/i);
    expect(within(kept).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/privacy",
    );
  });

  it("explains Apple revocation on every platform, the Mac controls and the manual fallback", () => {
    render(<DeleteAccountEn />);

    const section = screen
      .getByRole("heading", { level: 2, name: "If you use Sign in with Apple" })
      .closest("section") as HTMLElement;
    expect(section).toHaveAttribute("id", "sign-in-with-apple");
    expect(section).toHaveTextContent(
      /On every platform \(the web, iPhone and iPad, Android and Mac\), Apple asks you to confirm/,
    );
    expect(section).toHaveTextContent(/in a pop-up window on the web/);
    expect(section).toHaveTextContent(/in your browser on Android and Mac/);
    expect(section).toHaveTextContent(/If you cancel that step, your account is still deleted/);
    expect(section).toHaveTextContent(
      /On a Mac, Drafto waits while Apple.s page is open in your browser/,
    );
    expect(section).toHaveTextContent(
      /choose Continue without Apple in Drafto to delete your account anyway, or Cancel to stop and keep your account/,
    );
    expect(section).toHaveTextContent(/Ending Drafto.s access is best effort/);
    expect(section).toHaveTextContent(
      /If you cancel Apple.s confirmation, or something goes wrong with it or with Drafto.s request to Apple, Drafto can still be listed under your Apple ID\. You can remove it yourself/,
    );
    expect(section).toHaveTextContent(/open Settings, tap your name, then Sign-In & Security/);
    expect(section).toHaveTextContent(/Sign-In & Security/);
    expect(within(section).getByRole("link", { name: "account.apple.com" })).toHaveAttribute(
      "href",
      "https://account.apple.com",
    );
  });

  it("offers the support@drafto.eu email fallback", () => {
    render(<DeleteAccountEn />);

    expect(screen.getByRole("link", { name: "support@drafto.eu" })).toHaveAttribute(
      "href",
      "mailto:support@drafto.eu",
    );
    expect(screen.getByText(/within 30 days/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("privacy@drafto.eu");
  });

  it("links to the privacy policy and support page in the footer", () => {
    render(<DeleteAccountEn />);

    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/privacy",
    );
    expect(within(footer).getByRole("link", { name: "Support" })).toHaveAttribute(
      "href",
      "/support",
    );
  });
});
