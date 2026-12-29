import { describe, expect, it } from "vitest";

import { SIGNUP_EMAIL_REDIRECT_URL, englishTranslator } from "../src/index";

describe("auth copy shared by every platform", () => {
  it("sends the apps' confirmation link to the web login page's confirmed notice", () => {
    // The web login page shows englishTranslator.t("auth.emailConfirmed") only for exactly `confirmed=1`.
    const url = new URL(SIGNUP_EMAIL_REDIRECT_URL);

    expect(url.origin).toBe("https://drafto.eu");
    expect(url.pathname).toBe("/login");
    expect(url.searchParams.get("confirmed")).toBe("1");
  });

  it("does not claim an account was created, since an existing address gets the same answer", () => {
    expect(englishTranslator.t("auth.signupConfirmationSent")).toMatch(
      /^If this address is new to Drafto/,
    );
    expect(englishTranslator.t("auth.signupConfirmationSent")).toContain(
      "If you already have an account, just log in.",
    );
  });

  it("keeps the notices short, final sentences", () => {
    for (const copy of [
      englishTranslator.t("auth.accountDeleted"),
      englishTranslator.t("auth.emailConfirmed"),
      englishTranslator.t("common.signOutSynced"),
      englishTranslator.t("common.signOutUnknown"),
    ]) {
      expect(copy.endsWith(".")).toBe(true);
      expect(copy.length).toBeLessThan(80);
    }
  });

  it("asks the same sign-out question on mobile and desktop, whatever is pending", () => {
    expect(englishTranslator.t("common.signOutTitle")).toBe("Sign out?");
    // The E2E harnesses find the native alert's confirm button by these labels.
    expect(englishTranslator.t("common.signOut")).toBe("Sign out");
    expect(englishTranslator.t("common.signOutAnyway")).toBe("Sign out anyway");
    // Only the unsynced and unknown cases warn about losing changes.
    expect(englishTranslator.t("common.signOutSynced")).not.toMatch(/lost/);
    expect(englishTranslator.t("common.signOutUnknown")).toMatch(/lost\.$/);
  });

  it("names the password toggle so no label equals a field's own label", () => {
    expect(englishTranslator.t("auth.showPassword")).toBe("Show password");
    expect(englishTranslator.t("auth.hidePassword")).toBe("Hide password");
    for (const fieldLabel of ["Password", "New Password", "Confirm Password"]) {
      expect(englishTranslator.t("auth.showPassword")).not.toBe(fieldLabel);
      expect(englishTranslator.t("auth.hidePassword")).not.toBe(fieldLabel);
    }
  });
});
