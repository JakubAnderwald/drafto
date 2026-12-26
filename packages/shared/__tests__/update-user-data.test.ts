import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateUserData } from "../src/auth/update-user-data";

const project = { url: "https://project.supabase.co", anonKey: "anon" };

describe("updateUserData", () => {
  const realFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  it("sends the metadata as the given user", async () => {
    fetchMock.mockResolvedValue({ ok: true });
    await updateUserData(project, "token", { drafto_lang: "pl" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://project.supabase.co/auth/v1/user");
    expect(init).toMatchObject({
      method: "PUT",
      headers: { apikey: "anon", Authorization: "Bearer token" },
      body: '{"data":{"drafto_lang":"pl"}}',
    });
  });

  it("throws when Supabase refuses", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401 });
    await expect(updateUserData(project, "token", {})).rejects.toThrow("HTTP 401");
  });

  it("gives up on a request that hangs", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const update = expect(updateUserData(project, "token", {})).rejects.toThrow("aborted");
    vi.advanceTimersByTime(15_000);
    await update;
  });
});
