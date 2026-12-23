import type { ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { en } from "@drafto/shared/i18n/messages/en/index";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { LanguageProvider } from "@/components/i18n/language-provider";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth/enter-app", () => ({ enterApp: vi.fn() }));
const auth = {
  signInWithPassword: vi.fn(),
  signInWithOAuth: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  updateUser: vi.fn(),
};
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth }) }));

const { default: LoginPage } = await import("@/app/(auth)/login/page");
const { default: SignupPage } = await import("@/app/(auth)/signup/page");
const { default: ForgotPasswordPage } = await import("@/app/(auth)/forgot-password/page");
const { default: ResetPasswordPage } = await import("@/app/(auth)/reset-password/page");

/** The page in English, and a switch to Polish that keeps its state, as a refresh does. */
function renderSwitchable(Page: ComponentType) {
  const inLanguage = (locale: "en" | "pl") => (
    <LanguageProvider
      locale={locale}
      messages={locale === "pl" ? pl : undefined}
      preference={locale}
    >
      <Page />
    </LanguageProvider>
  );
  const { rerender } = render(inLanguage("en"));
  return () => rerender(inLanguage("pl"));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("an error already on screen follows the language", () => {
  it("under the login fields, and stays gone for a field edited since", async () => {
    const user = userEvent.setup();
    const switchToPolish = renderSwitchable(LoginPage);
    await user.click(screen.getByRole("button", { name: "Log in" }));
    expect(screen.getByText("Please enter your password.")).toBeInTheDocument();
    expect(screen.getByText(en["auth.emailRequired"])).toBeInTheDocument();
    await user.type(screen.getByLabelText("Email"), "a@example.com");

    switchToPolish();
    expect(screen.getByText("Podaj hasło.")).toBeInTheDocument();
    expect(screen.queryByText(pl["auth.emailRequired"])).not.toBeInTheDocument();
    expect(screen.getByLabelText("E-mail")).toHaveValue("a@example.com");
  });

  it("in the login banner", async () => {
    const user = userEvent.setup();
    auth.signInWithPassword.mockResolvedValue({
      error: { code: "invalid_credentials", message: "Invalid login credentials" },
    });
    const switchToPolish = renderSwitchable(LoginPage);
    await user.type(screen.getByLabelText("Email"), "a@example.com");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Log in" }));
    await screen.findByRole("alert");

    switchToPolish();
    expect(screen.getByRole("alert")).toHaveTextContent("Nieprawidłowy e-mail lub hasło.");
  });

  it("on the sign-up form", async () => {
    const user = userEvent.setup();
    const switchToPolish = renderSwitchable(SignupPage);
    await user.type(screen.getByLabelText("Password"), "123");
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    switchToPolish();
    expect(screen.getByText("Hasło musi mieć co najmniej 6 znaków.")).toBeInTheDocument();
  });

  it("on the forgotten-password form, when the request itself fails", async () => {
    const user = userEvent.setup();
    auth.resetPasswordForEmail.mockRejectedValue(new Error("Failed to fetch"));
    const switchToPolish = renderSwitchable(ForgotPasswordPage);
    await user.type(screen.getByLabelText("Email"), "a@example.com");
    await user.click(screen.getByRole("button", { name: /reset link/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to fetch");

    switchToPolish();
    expect(screen.getByRole("alert")).toHaveTextContent(pl["auth.resetLinkFailed"]);
  });

  it("on the new-password form", async () => {
    const user = userEvent.setup();
    const switchToPolish = renderSwitchable(ResetPasswordPage);
    await user.type(screen.getByLabelText("New Password"), "secret-1");
    await user.type(screen.getByLabelText("Confirm Password"), "secret-2");
    await user.click(screen.getByRole("button", { name: en["auth.resetPassword"] }));

    switchToPolish();
    expect(screen.getByRole("alert")).toHaveTextContent("Hasła nie są takie same.");
  });

  it("under the Google and Apple buttons", async () => {
    const user = userEvent.setup();
    auth.signInWithOAuth.mockRejectedValue(new Error("offline"));
    const switchToPolish = renderSwitchable(LoginPage);
    await user.click(screen.getByRole("button", { name: "Google" }));
    await screen.findByRole("alert");

    switchToPolish();
    expect(screen.getByRole("alert")).toHaveTextContent(pl["errors.generic"]);
  });
});
