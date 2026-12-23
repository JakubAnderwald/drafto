import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BYTES_PER_MEGABYTE } from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { LanguageProvider } from "@/components/i18n/language-provider";

const router = { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth/enter-app", () => ({ enterApp: vi.fn() }));

const auth = {
  signInWithPassword: vi.fn(),
  signInWithOAuth: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(),
  getSession: vi.fn(),
};
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth }) }));

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  },
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const { default: LoginPage } = await import("@/app/(auth)/login/page");
const { default: SignupPage } = await import("@/app/(auth)/signup/page");
const { default: ForgotPasswordPage } = await import("@/app/(auth)/forgot-password/page");
const { default: ResetPasswordPage } = await import("@/app/(auth)/reset-password/page");
const { SettingsContent } = await import("@/components/settings/settings-content");
const { LanguageSection } = await import("@/components/settings/language-section");

function renderPolish(ui: ReactElement) {
  return render(
    <LanguageProvider locale="pl" messages={pl} preference="pl">
      {ui}
    </LanguageProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("auth pages in Polish", () => {
  it("translates the login form, its validation and Supabase's errors", async () => {
    const user = userEvent.setup();
    auth.signInWithPassword.mockResolvedValue({
      error: { code: "invalid_credentials", message: "Invalid login credentials" },
    });
    renderPolish(<LoginPage />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Logowanie");
    await user.click(screen.getByRole("button", { name: "Zaloguj się" }));
    expect(screen.getByText("Podaj swój adres e-mail.")).toBeInTheDocument();
    expect(screen.getByText("Podaj hasło.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("E-mail"), "a@example.com");
    await user.type(screen.getByLabelText("Hasło"), "wrong-password");
    await user.click(screen.getByRole("button", { name: "Zaloguj się" }));
    expect(await screen.findByText("Nieprawidłowy e-mail lub hasło.")).toBeInTheDocument();
  });

  it("translates the signup form", async () => {
    const user = userEvent.setup();
    renderPolish(<SignupPage />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Utwórz konto");
    expect(screen.getByPlaceholderText("Min. 6 znaków")).toBeInTheDocument();
    await user.type(screen.getByLabelText("E-mail"), "a@example.com");
    await user.type(screen.getByLabelText("Hasło"), "123");
    await user.click(screen.getByRole("button", { name: "Zarejestruj się" }));
    expect(screen.getByText("Hasło musi mieć co najmniej 6 znaków.")).toBeInTheDocument();
    expect(auth.signUp).not.toHaveBeenCalled();

    // The confirmation email arrives in the language of the form.
    auth.signUp.mockResolvedValue({ data: { user: { id: "u1" }, session: null }, error: null });
    await user.type(screen.getByLabelText("Hasło"), "456");
    await user.click(screen.getByRole("button", { name: "Zarejestruj się" }));
    expect(auth.signUp.mock.calls[0][0].options.data).toEqual({ drafto_lang: "pl" });
  });

  it("puts the bold address inside the Polish sentence", async () => {
    const user = userEvent.setup();
    auth.resetPasswordForEmail.mockResolvedValue({ error: null });
    renderPolish(<ForgotPasswordPage />);

    await user.type(screen.getByLabelText("E-mail"), "a@example.com");
    await user.click(screen.getByRole("button", { name: "Wyślij link" }));

    const address = await screen.findByText("a@example.com");
    expect(address.tagName).toBe("STRONG");
    expect(address.parentElement).toHaveTextContent(
      "Wysłaliśmy link do zresetowania hasła na adres a@example.com. Sprawdź pocztę",
    );
  });

  it("never shows Supabase's English text when a new password is refused", async () => {
    const user = userEvent.setup();
    auth.updateUser.mockResolvedValue({ error: { message: "Auth session missing!" } });
    renderPolish(<ResetPasswordPage />);

    await user.type(screen.getByLabelText("Nowe hasło"), "secret-1");
    await user.type(screen.getByLabelText("Powtórz hasło"), "secret-2");
    await user.click(screen.getByRole("button", { name: "Ustaw hasło" }));
    expect(screen.getByText("Hasła nie są takie same.")).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Powtórz hasło"));
    await user.type(screen.getByLabelText("Powtórz hasło"), "secret-1");
    await user.click(screen.getByRole("button", { name: "Ustaw hasło" }));
    expect(await screen.findByText("Coś poszło nie tak. Spróbuj ponownie.")).toBeInTheDocument();
    expect(screen.queryByText(/session missing/)).not.toBeInTheDocument();
  });
});

describe("settings in Polish", () => {
  it("translates the sections, dates and sizes", async () => {
    const answers: Record<string, unknown> = {
      "/api/api-keys": [
        {
          id: "k1",
          name: "Claude",
          key_prefix: "dk_abc",
          created_at: "2026-03-05T12:00:00.000Z",
          last_used_at: null,
          revoked_at: null,
        },
      ],
      "/api/storage-usage": {
        usedBytes: 12.4 * BYTES_PER_MEGABYTE,
        quotaBytes: 50 * BYTES_PER_MEGABYTE,
      },
      "/api/content-usage": { usedBytes: BYTES_PER_MEGABYTE, quotaBytes: null },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({ ok: true, json: async () => answers[url] })),
    );
    try {
      renderPolish(<SettingsContent buildCommit="abc1234" />);

      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Ustawienia");
      expect(await screen.findByText(/Utworzono 5\.03\.2026/)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByText("Miejsce na pliki: zajęte 12,4 MB z 50 MB")).toBeInTheDocument(),
      );
      expect(screen.getByText("Notatki: zajęte 1 MB")).toBeInTheDocument();
      const about = within(screen.getByTestId("about-section"));
      expect(about.getByRole("link", { name: "Polityka prywatności" })).toBeInTheDocument();
      expect(screen.getByTestId("build-commit")).toHaveTextContent("Kompilacja abc1234");
      expect(screen.getByTestId("language-section")).toBeInTheDocument();
      expect(about.getByRole("link", { name: "Pomoc" })).toHaveAttribute("href", "/pl/pomoc");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("saves the language on the account of a signed-in user", async () => {
    const user = userEvent.setup();
    auth.updateUser.mockResolvedValue({ error: null });
    auth.getSession.mockResolvedValue({ data: { session: {} } });
    document.cookie = "sb-test-auth-token=session; Path=/";
    try {
      renderPolish(<LanguageSection />);
      await user.click(screen.getByRole("radio", { name: "English" }));
      await waitFor(() =>
        expect(auth.updateUser).toHaveBeenCalledWith({ data: { drafto_lang: "en" } }),
      );
    } finally {
      document.cookie = "sb-test-auth-token=; Max-Age=0; Path=/";
      document.cookie = "drafto_lang=; Max-Age=0; Path=/";
    }
  });

  it("saves the picked language in a cookie and refreshes the page's texts", async () => {
    const user = userEvent.setup();
    renderPolish(<LanguageSection />);

    const group = within(screen.getByRole("group", { name: "Język" }));
    expect(group.getByRole("radio", { name: "Polski" })).toBeChecked();
    try {
      await user.click(group.getByRole("radio", { name: "English" }));
      expect(document.cookie).toContain("drafto_lang=en");
      expect(router.refresh).toHaveBeenCalledTimes(1);

      await user.click(group.getByRole("radio", { name: "Systemowy" }));
      expect(document.cookie).not.toContain("drafto_lang");
    } finally {
      document.cookie = "drafto_lang=; Max-Age=0; Path=/";
    }
  });
});
