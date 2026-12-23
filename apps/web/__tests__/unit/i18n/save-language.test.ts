import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateUser = vi.fn();
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth: { updateUser } }) }));
const reportError = vi.fn();
vi.mock("@/lib/report-error", () => ({
  reportError: (...args: unknown[]) => reportError(...args),
}));

const { saveLanguage } = await import("@/lib/i18n/save-language");
const { hasSavedLanguage, savedLanguage } = await import("@/lib/i18n/saved-language");

describe("saveLanguage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateUser.mockResolvedValue({ error: null });
    document.cookie = "sb-test-auth-token=session; Path=/";
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.cookie = "sb-test-auth-token=; Max-Age=0; Path=/";
  });

  it("saves the choice on the account", async () => {
    await saveLanguage("pl");
    expect(updateUser).toHaveBeenCalledWith({ data: { drafto_lang: "pl" } });
  });

  it("saves the browser's language for the system choice", async () => {
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["pl-PL", "en"]);
    await saveLanguage("system");
    expect(updateUser).toHaveBeenCalledWith({ data: { drafto_lang: "pl" } });
  });

  it("does nothing when signed out", async () => {
    document.cookie = "sb-test-auth-token=; Max-Age=0; Path=/";
    await saveLanguage("pl");
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("reports a failure and never throws", async () => {
    const refused = { message: "refused" };
    updateUser.mockResolvedValueOnce({ error: refused });
    await saveLanguage("pl");
    const offline = new Error("offline");
    updateUser.mockRejectedValueOnce(offline);
    await saveLanguage("pl");

    expect(reportError.mock.calls).toEqual([
      [refused, "i18n:save-language", { level: "warning" }],
      [offline, "i18n:save-language", { level: "warning" }],
    ]);
  });
});

describe("the saved language", () => {
  it("is read from Drafto's own key, never from the one Google fills", () => {
    expect(savedLanguage({ drafto_lang: "pl" })).toBe("pl");
    expect(savedLanguage({ locale: "pl" })).toBe("en");
    expect(hasSavedLanguage({ locale: "pl" })).toBe(false);
  });

  it("is English for a missing or unknown value", () => {
    for (const metadata of [undefined, null, {}, { drafto_lang: 5 }, { drafto_lang: "de" }]) {
      expect(savedLanguage(metadata)).toBe("en");
      expect(hasSavedLanguage(metadata)).toBe(false);
    }
  });
});
