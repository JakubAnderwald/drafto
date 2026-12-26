import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { createAccountLanguage, type AccountLanguage } from "../../src/i18n/account-language";

const store = new Map<string, string>();
const set = vi.fn<(key: string, value: string) => void>();
const getSession = vi.fn();
const getUser = vi.fn();
const update = vi.fn();
let markLanguagePending: AccountLanguage["markLanguagePending"];
let saveAccountLanguage: AccountLanguage["saveAccountLanguage"];

const pending = (userId: string) => store.get(`drafto_language_pending_${userId}`);
const sent = () => update.mock.calls.map(([, data]) => data.drafto_lang);

function signIn(id: string, metadata: Record<string, unknown> = {}) {
  getSession.mockResolvedValue({
    data: { session: { access_token: `token-${id}`, user: { id, user_metadata: metadata } } },
    error: null,
  });
  getUser.mockResolvedValue({ data: { user: { id, user_metadata: metadata } }, error: null });
}

describe("saveAccountLanguage", () => {
  let warn: MockInstance;

  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    set.mockReset().mockImplementation((key, value) => void store.set(key, value));
    ({ markLanguagePending, saveAccountLanguage } = createAccountLanguage({
      store: { get: (key) => store.get(key), set },
      auth: { getSession, getUser },
      updateUserData: update,
    }));
    update.mockReset().mockResolvedValue(undefined);
    signIn("u1");
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("sends a pending choice, over a language the account already has", async () => {
    signIn("u1", { drafto_lang: "en" });
    markLanguagePending("u1", "pl");
    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl"]);
    expect(pending("u1")).toBe("sent");
  });

  it("keeps the choice pending until the account confirms it", async () => {
    markLanguagePending("u1", "pl");
    update.mockRejectedValueOnce(new Error("offline"));
    await saveAccountLanguage("u1", "pl");
    expect(pending("u1")).toBe("pl");

    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl", "pl"]);
    expect(pending("u1")).toBe("sent");
  });

  it("sends two quick choices in order, so the last one wins", async () => {
    let finishFirst!: () => void;
    update.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)));
    markLanguagePending("u1", "pl");
    const first = saveAccountLanguage("u1", "pl");
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    markLanguagePending("u1", "en");
    const second = saveAccountLanguage("u1", "en");
    expect(sent()).toEqual(["pl"]);

    finishFirst();
    await Promise.all([first, second]);
    expect(sent()).toEqual(["pl", "en"]);
    expect(pending("u1")).toBe("sent");
  });

  it("keeps a choice made the moment the one before it is confirmed", async () => {
    markLanguagePending("u1", "pl");
    const first = saveAccountLanguage("u1", "pl");
    let second: Promise<void> | undefined;
    set.mockImplementation((key, value) => {
      store.set(key, value);
      if (value !== "sent" || second) return;
      markLanguagePending("u1", "en");
      second = saveAccountLanguage("u1", "en");
    });
    await first;
    await second;
    expect(sent()).toEqual(["pl", "en"]);
  });

  it("gives an account without a language the app's", async () => {
    await saveAccountLanguage("u1", "pl");
    expect(sent()).toEqual(["pl"]);
  });

  it("leaves an account that has a language alone", async () => {
    signIn("u1", { drafto_lang: "en" });
    await saveAccountLanguage("u1", "pl");
    expect(getUser).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("never overwrites a choice made on another device since this session was stored", async () => {
    getUser.mockResolvedValue({
      data: { user: { id: "u1", user_metadata: { drafto_lang: "en" } } },
      error: null,
    });
    await saveAccountLanguage("u1", "pl");
    expect(update).not.toHaveBeenCalled();
  });

  it("asks and saves with the token of the session it started with", async () => {
    await saveAccountLanguage("u1", "pl");
    expect(getUser).toHaveBeenCalledWith("token-u1");
    expect(update).toHaveBeenCalledWith("token-u1", { drafto_lang: "pl" });
  });

  it("never sends one user's choice for another", async () => {
    markLanguagePending("u1", "pl");
    signIn("u2", { drafto_lang: "en" });
    await saveAccountLanguage("u2", "pl");
    await saveAccountLanguage("u1", "pl"); // Queued before the account changed.
    expect(update).not.toHaveBeenCalled();
    expect(pending("u1")).toBe("pl");
  });

  it("warns instead of throwing when a choice can't be kept", () => {
    set.mockImplementation(() => {
      throw new Error("full");
    });
    expect(() => markLanguagePending("u1", "pl")).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a session", async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    markLanguagePending("u1", "pl");
    await saveAccountLanguage("u1", "pl");
    expect(update).not.toHaveBeenCalled();
  });

  it("changes nothing when the account can't be read, and never throws", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("offline") });
    await expect(saveAccountLanguage("u1", "pl")).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
