import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPostHogClient } from "@/lib/posthog/client";

// The client reads NODE_ENV and the PostHog key through `@/env`; each case sets them here.
const mockEnv = vi.hoisted(() => ({
  NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  NEXT_PUBLIC_POSTHOG_KEY: "phc_test" as string | undefined,
  NEXT_PUBLIC_POSTHOG_HOST: undefined as string | undefined,
  NODE_ENV: "test" as "development" | "test" | "production",
}));
vi.mock("@/env", () => ({ env: mockEnv }));

const mockPosthog = vi.hoisted(() => ({
  __loaded: false,
  init: vi.fn(),
  register: vi.fn(),
}));
vi.mock("posthog-js", () => ({ default: mockPosthog }));

describe("getPostHogClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPosthog.__loaded = false;
    mockEnv.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    mockEnv.NODE_ENV = "test";
  });

  it('registers environment "production" when NODE_ENV is production', () => {
    mockEnv.NODE_ENV = "production";

    expect(getPostHogClient()).toBe(mockPosthog);

    expect(mockPosthog.register).toHaveBeenCalledWith({ environment: "production" });
  });

  it.each(["development", "test"] as const)(
    'registers environment "development" when NODE_ENV is %s',
    (nodeEnv) => {
      mockEnv.NODE_ENV = nodeEnv;

      getPostHogClient();

      expect(mockPosthog.register).toHaveBeenCalledWith({ environment: "development" });
    },
  );

  it("returns null and initialises nothing without a PostHog key", () => {
    mockEnv.NEXT_PUBLIC_POSTHOG_KEY = undefined;

    expect(getPostHogClient()).toBeNull();
    expect(mockPosthog.init).not.toHaveBeenCalled();
    expect(mockPosthog.register).not.toHaveBeenCalled();
  });

  it("does not register again once PostHog is loaded", () => {
    mockPosthog.__loaded = true;

    expect(getPostHogClient()).toBe(mockPosthog);
    expect(mockPosthog.init).not.toHaveBeenCalled();
    expect(mockPosthog.register).not.toHaveBeenCalled();
  });
});
