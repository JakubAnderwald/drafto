import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateUser = vi.fn();
const getSession = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getSession, updateUser } }),
}));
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
    getSession.mockResolvedValue({ data: { session: { user: { id: "u1" } } } });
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

  it("leaves a pending password reset alone", async () => {
    // A failed updateUser() deletes this cookie, and the link in the email stops working.
    document.cookie = "sb-test-auth-token=; Max-Age=0; Path=/";
    document.cookie = "sb-test-auth-token-code-verifier=v; Path=/";
    try {
      await saveLanguage("pl");
      expect(getSession).not.toHaveBeenCalled();
      expect(updateUser).not.toHaveBeenCalled();
    } finally {
      document.cookie = "sb-test-auth-token-code-verifier=; Max-Age=0; Path=/";
    }
  });

  it("does nothing when the cookie's session is over", async () => {
    getSession.mockResolvedValue({ data: { session: null } });
    await saveLanguage("pl");
    expect(updateUser).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("reports a session it could not read, and changes nothing", async () => {
    const unreadable = { message: "refresh failed" };
    getSession.mockResolvedValue({ data: { session: null }, error: unreadable });
    await saveLanguage("pl");
    expect(updateUser).not.toHaveBeenCalled();
    expect(reportError.mock.calls).toEqual([
      [unreadable, "i18n:save-language", { level: "warning" }],
    ]);
  });

  it("saves quick choices one at a time, in order, also after a failure", async () => {
    let failFirst: (reason: Error) => void = () => {};
    updateUser.mockReturnValueOnce(new Promise((_resolve, reject) => (failFirst = reject)));
    const first = saveLanguage("pl");
    const second = saveLanguage("en");
    await vi.waitFor(() => expect(updateUser).toHaveBeenCalledOnce());
    // Long enough for the second save to start, if nothing held it back.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateUser).toHaveBeenCalledOnce();

    failFirst(new Error("offline"));
    await Promise.all([first, second]);
    expect(updateUser.mock.calls.map(([attributes]) => attributes.data.drafto_lang)).toEqual([
      "pl",
      "en",
    ]);
  });

  it("recognises a session split into chunks", async () => {
    document.cookie = "sb-test-auth-token=; Max-Age=0; Path=/";
    document.cookie = "sb-test-auth-token.0=session; Path=/";
    try {
      await saveLanguage("pl");
      expect(updateUser).toHaveBeenCalledOnce();
    } finally {
      document.cookie = "sb-test-auth-token.0=; Max-Age=0; Path=/";
    }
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
