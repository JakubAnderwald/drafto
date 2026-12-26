import * as SecureStore from "expo-secure-store";

import { markLanguagePending, saveAccountLanguage } from "@/lib/save-language";
import { supabase } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({
  supabase: { auth: { getSession: jest.fn(), getUser: jest.fn(), updateUser: jest.fn() } },
}));

const getSession = supabase.auth.getSession as jest.Mock;
const getUser = supabase.auth.getUser as jest.Mock;
const updateUser = supabase.auth.updateUser as jest.Mock;

const store = new Map<string, string>();
const sent = () => updateUser.mock.calls.map(([{ data }]) => data.drafto_lang);

function signIn(id: string, metadata: Record<string, unknown> = {}) {
  getSession.mockResolvedValue({
    data: { session: { user: { id, user_metadata: metadata } } },
    error: null,
  });
  getUser.mockResolvedValue({ data: { user: { id, user_metadata: metadata } }, error: null });
}

describe("saveAccountLanguage", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    store.clear();
    jest.clearAllMocks();
    jest.mocked(SecureStore.getItem).mockImplementation((key) => store.get(key) ?? null);
    jest.mocked(SecureStore.setItem).mockImplementation((key, value) => void store.set(key, value));
    jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      store.delete(key);
    });
    updateUser.mockReset().mockResolvedValue({ error: null });
    signIn("u1");
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("sends a pending choice, over a language the account already has", async () => {
    signIn("u1", { drafto_lang: "en" });
    markLanguagePending("u1", "pl");
    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl"]);
    expect(store.size).toBe(0);
  });

  it("keeps the choice pending until the account confirms it", async () => {
    markLanguagePending("u1", "pl");
    updateUser.mockResolvedValueOnce({ error: new Error("offline") });
    await saveAccountLanguage("u1", "pl");
    expect(store.size).toBe(1);

    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl", "pl"]);
    expect(store.size).toBe(0);
  });

  it("sends two quick choices in order, so the last one wins", async () => {
    let finishFirst!: (value: { error: null }) => void;
    updateUser.mockReturnValueOnce(
      new Promise<{ error: null }>((resolve) => (finishFirst = resolve)),
    );
    markLanguagePending("u1", "pl");
    const first = saveAccountLanguage("u1", "pl");
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    markLanguagePending("u1", "en");
    const second = saveAccountLanguage("u1", "en");
    expect(sent()).toEqual(["pl"]);

    finishFirst({ error: null });
    await Promise.all([first, second]);
    expect(sent()).toEqual(["pl", "en"]);
    expect(store.size).toBe(0);
  });

  it("gives an account without a language the app's", async () => {
    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl"]);
  });

  it("leaves an account that has a language alone", async () => {
    signIn("u1", { drafto_lang: "en" });
    await saveAccountLanguage("u1", "pl");
    expect(getUser).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("never overwrites a choice made on another device since this session was stored", async () => {
    getUser.mockResolvedValue({
      data: { user: { id: "u1", user_metadata: { drafto_lang: "en" } } },
      error: null,
    });
    await saveAccountLanguage("u1", "pl");
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("never sends one user's choice for another", async () => {
    markLanguagePending("u1", "pl");
    signIn("u2", { drafto_lang: "en" });
    await saveAccountLanguage("u2", "pl");
    await saveAccountLanguage("u1", "pl"); // Queued before the account changed.
    expect(updateUser).not.toHaveBeenCalled();
    expect(store.size).toBe(1);
  });

  it("does nothing without a session, which would break a password-reset link", async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    markLanguagePending("u1", "pl");
    await saveAccountLanguage("u1", "pl");
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("changes nothing when the account can't be read, and never throws", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("offline") });
    await expect(saveAccountLanguage("u1", "pl")).resolves.toBeUndefined();
    expect(updateUser).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
