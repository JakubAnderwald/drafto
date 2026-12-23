import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { LanguageProvider } from "@/components/i18n/language-provider";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { SingleAddressLink } from "@/components/i18n/single-address-link";

const refresh = vi.fn();
const pathname = { current: "/" };
vi.mock("next/navigation", () => ({
  usePathname: () => pathname.current,
  useRouter: () => ({ refresh }),
}));
const updateUser = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: { updateUser, getSession: async () => ({ data: { session: {} } }) },
  }),
}));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

function renderAt(path: string, locale: "en" | "pl" = "en") {
  pathname.current = path;
  return render(
    <LanguageProvider
      locale={locale}
      messages={locale === "pl" ? pl : undefined}
      preference="system"
    >
      <LanguageSwitcher />
    </LanguageProvider>,
  );
}

const originalLocation = window.location;
const assign = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  updateUser.mockResolvedValue({ error: null });
  Object.defineProperty(window, "location", {
    writable: true,
    value: { ...originalLocation, protocol: "http:", assign },
  });
});
afterEach(() => {
  Object.defineProperty(window, "location", { writable: true, value: originalLocation });
  for (const name of ["drafto_lang", "sb-test-auth-token"]) {
    document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
});

/** Clicks and says whether the browser would follow the link. */
function follows(link: HTMLElement, init: MouseEventInit = {}): boolean {
  const click = createEvent.click(link, init);
  fireEvent(link, click);
  return !click.defaultPrevented;
}

describe("LanguageSwitcher on a public page", () => {
  it.each([
    ["/", "en", "Polski", "/pl"],
    ["/welcome", "en", "Polski", "/pl"],
    ["/signup", "en", "Polski", "/pl/rejestracja"],
    ["/pl/polityka-prywatnosci", "pl", "English", "/privacy"],
  ] as const)("on %s (%s) links %s at %s", (path, locale, name, href) => {
    renderAt(path, locale);
    const link = screen.getByRole("link", { name });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("lang", locale === "en" ? "pl" : "en");
  });

  it("remembers the choice and lets the browser follow the link", () => {
    renderAt("/pl/pomoc", "pl");
    expect(follows(screen.getByRole("link", { name: "English" }))).toBe(true);
    expect(document.cookie).toContain("drafto_lang=en");
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("saves the choice on a signed-in user's account before it leaves", async () => {
    document.cookie = "sb-test-auth-token=session; Path=/";
    let finish: (value: { error: null }) => void = () => {};
    updateUser.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderAt("/support");

    expect(follows(screen.getByRole("link", { name: "Polski" }))).toBe(false);
    await waitFor(() => expect(updateUser).toHaveBeenCalledWith({ data: { drafto_lang: "pl" } }));
    expect(assign).not.toHaveBeenCalled();
    finish({ error: null });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/pl/pomoc"));
  });

  it("leaves after a moment even when saving hangs", async () => {
    document.cookie = "sb-test-auth-token=session; Path=/";
    updateUser.mockReturnValue(new Promise(() => {}));
    renderAt("/support");
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("link", { name: "Polski" }));
      await vi.advanceTimersByTimeAsync(900);
      expect(assign).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(assign).toHaveBeenCalledWith("/pl/pomoc");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves opening in a new tab to the browser", () => {
    document.cookie = "sb-test-auth-token=session; Path=/";
    renderAt("/support");
    expect(follows(screen.getByRole("link", { name: "Polski" }), { metaKey: true })).toBe(true);
  });
});

describe("LanguageSwitcher on a page with one address", () => {
  it("refreshes in place, so a half-filled form stays", () => {
    renderAt("/login");
    fireEvent.click(screen.getByRole("button", { name: "Polski" }));
    expect(document.cookie).toContain("drafto_lang=pl");
    expect(refresh).toHaveBeenCalledOnce();
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("SingleAddressLink", () => {
  it("keeps its address and class in both languages", () => {
    const link = (
      <SingleAddressLink href="/login" className="ui-link">
        Log in
      </SingleAddressLink>
    );
    const { unmount } = render(link);
    expect(screen.getByRole("link")).toHaveAttribute("href", "/login");
    unmount();
    render(
      <LanguageProvider locale="pl" messages={pl} preference="system">
        {link}
      </LanguageProvider>,
    );
    expect(screen.getByRole("link")).toHaveAttribute("href", "/login");
    expect(screen.getByRole("link")).toHaveClass("ui-link");
  });
});
