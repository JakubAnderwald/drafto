import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const SECRET = "r".repeat(40);
const mockEnv: { STORE_RATINGS_SECRET: string | undefined } = { STORE_RATINGS_SECRET: SECRET };
vi.mock("@/env", () => ({
  env: {
    get STORE_RATINGS_SECRET() {
      return mockEnv.STORE_RATINGS_SECRET;
    },
  },
}));

const mockInsert = vi.fn();
const mockFrom = vi.fn(() => ({ insert: mockInsert }));
const mockCreateAdminClient = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: (...args: unknown[]) => mockCreateAdminClient(...args),
}));

const mockCaptureMessage = vi.fn();
vi.mock("@sentry/nextjs", () => ({
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

const mockReportError = vi.fn();
vi.mock("@/lib/report-error", () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
}));

const { POST } = await import("@/app/api/cron/store-ratings/route");

const IOS = {
  store: "ios",
  averageRating: 4.6,
  ratingCount: 120,
  newReviewCount: 3,
  lowestNewReviewStar: 2,
};
const READOUT = {
  readings: [
    IOS,
    {
      store: "android",
      averageRating: null,
      ratingCount: null,
      newReviewCount: 0,
      lowestNewReviewStar: null,
    },
  ],
};

function request(body: unknown, auth: string | null = `Bearer ${SECRET}`) {
  return new NextRequest("http://localhost:3000/api/cron/store-ratings", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      ...(auth === null ? {} : { Authorization: auth }),
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.STORE_RATINGS_SECRET = SECRET;
  mockInsert.mockResolvedValue({ error: null });
  mockCreateAdminClient.mockReturnValue({ from: mockFrom });
});

describe("POST /api/cron/store-ratings", () => {
  it("stores a readout as one row per store", async () => {
    const res = await POST(request(READOUT));

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ inserted: 2 });
    expect(mockCreateAdminClient).toHaveBeenCalledWith("web-cron");
    expect(mockFrom).toHaveBeenCalledWith("store_rating_snapshots");
    expect(mockInsert).toHaveBeenCalledWith([
      {
        store: "ios",
        average_rating: 4.6,
        rating_count: 120,
        new_review_count: 3,
        lowest_new_review_star: 2,
      },
      {
        store: "android",
        average_rating: null,
        rating_count: null,
        new_review_count: 0,
        lowest_new_review_star: null,
      },
    ]);
  });

  it.each([
    ["no Authorization header", null],
    ["a wrong secret", `Bearer ${"x".repeat(40)}`],
    ["the secret without Bearer", SECRET],
    ["another route's secret", `Bearer ${"s".repeat(40)}`],
  ])("refuses %s with 401 and stores nothing", async (_name, auth) => {
    const res = await POST(request(READOUT, auth));

    expect(res.status).toBe(401);
    expect(mockCreateAdminClient).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("answers 500 and reports when the secret isn't configured", async () => {
    mockEnv.STORE_RATINGS_SECRET = undefined;

    const res = await POST(request(READOUT));

    expect(res.status).toBe(500);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining("STORE_RATINGS_SECRET is not set"),
      "error",
    );
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("answers 400 for a body that isn't JSON", async () => {
    const res = await POST(request("{"));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Body must be JSON");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it.each([
    ["no readings", { readings: [] }, "readings"],
    ["an unknown store", { readings: [{ ...IOS, store: "windows" }] }, "readings.0.store"],
    ["a store twice", { readings: [IOS, IOS] }, "readings"],
    ["a rating out of range", { readings: [{ ...IOS, averageRating: 6 }] }, "readings.0"],
    [
      "a lowest star without reviews",
      { readings: [{ ...IOS, newReviewCount: 0 }] },
      "readings.0.lowestNewReviewStar",
    ],
    ["an extra field", { readings: [{ ...IOS, note: "x" }] }, "readings.0"],
    ["no body fields", {}, "readings"],
  ])("rejects %s with 400 and names the field", async (_name, body, path) => {
    const res = await POST(request(body));

    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toMatch(new RegExp(`^Invalid readout: ${path.replace(/\./g, "\\.")}`));
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("answers 500 when the service-role client can't be built", async () => {
    mockCreateAdminClient.mockImplementation(() => {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured");
    });

    const res = await POST(request(READOUT));

    expect(res.status).toBe(500);
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), "store-ratings:client");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("answers 500 and reports a failed insert", async () => {
    mockInsert.mockResolvedValue({ error: { code: "23514", message: "check constraint" } });

    const res = await POST(request(READOUT));

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to store the readout");
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "store_rating_snapshots insert failed: check constraint",
      }),
      "store-ratings:insert",
      { extra: { code: "23514" } },
    );
  });
});
