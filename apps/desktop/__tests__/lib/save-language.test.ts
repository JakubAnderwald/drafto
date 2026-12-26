import { Settings } from "react-native";

import { markLanguagePending, saveAccountLanguage } from "@/lib/save-language";
import { supabase } from "@/lib/supabase";

jest.mock("@/lib/config", () => ({
  supabaseUrl: "https://project.supabase.co",
  supabaseAnonKey: "anon",
}));
jest.mock("@/lib/supabase", () => ({
  supabase: { auth: { getSession: jest.fn(), getUser: jest.fn() } },
}));

const fetchMock = jest.fn();
const realFetch = globalThis.fetch;

// The rules of the save are tested in packages/shared/__tests__/i18n/account-language.test.ts.
describe("the account's language", () => {
  beforeEach(() => {
    globalThis.fetch = fetchMock.mockReset().mockResolvedValue({ ok: true });
    jest.mocked(supabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { access_token: "token", user: { id: "u1", user_metadata: {} } } },
      error: null,
    });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("keeps a choice in the user defaults until Supabase has it", async () => {
    markLanguagePending("u1", "pl");
    expect(Settings.get("drafto_language_pending_u1")).toBe("pl");

    await saveAccountLanguage("u1", "pl");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://project.supabase.co/auth/v1/user");
    expect(init).toMatchObject({
      method: "PUT",
      headers: { apikey: "anon", Authorization: "Bearer token" },
      body: '{"data":{"drafto_lang":"pl"}}',
    });
    expect(Settings.get("drafto_language_pending_u1")).toBe("sent");
  });

  it("asks Supabase about the account before giving it a language", async () => {
    jest.mocked(supabase.auth.getUser as jest.Mock).mockResolvedValue({
      data: { user: { id: "u1", user_metadata: { drafto_lang: "en" } } },
      error: null,
    });
    await saveAccountLanguage("u1", "pl");
    expect(supabase.auth.getUser).toHaveBeenCalledWith("token");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
