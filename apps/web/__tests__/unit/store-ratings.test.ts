import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoreRatingRow } from "@/lib/metrics/rpc-schemas";
import {
  PLAY_CONSOLE_URL,
  storeRatingAttentionLine,
  storeRatingProblemLine,
  storeRatingProblems,
  storeRatingViews,
} from "@/lib/metrics/store-ratings";
import { APP_STORE_URL, GOOGLE_PLAY_URL } from "@/lib/store-links";

const row = (
  store: StoreRatingRow["store"],
  over: Partial<StoreRatingRow> = {},
): StoreRatingRow => ({
  store,
  average_rating: 4.6,
  rating_count: 1234,
  new_review_count: 0,
  lowest_new_review_star: null,
  captured_at: "2026-11-15T19:00:00+00:00",
  previous_average_rating: 4.5,
  previous_rating_count: 1230,
  previous_captured_at: "2026-11-08T19:00:00+00:00",
  rating_change: 0.1,
  rating_count_change: 4,
  stale: false,
  rating_dropped: false,
  low_star_review: false,
  ...over,
});

afterEach(() => {
  vi.doUnmock("@/lib/store-links");
  vi.resetModules();
});

describe("storeRatingViews (ADR 0118)", () => {
  it("always returns iOS, Android and macOS, a store with no reading as missing", () => {
    const views = storeRatingViews([row("macos"), row("ios")]);
    expect(views.map((v) => [v.store, v.label, v.status])).toEqual([
      ["ios", "iOS", "ok"],
      ["android", "Android", "missing"],
      ["macos", "macOS", "ok"],
    ]);
    expect(views[1]).toMatchObject({
      rating: "—",
      ratingCount: "—",
      change: "—",
      newReviews: "—",
      capturedAt: null,
      attention: false,
    });
    expect(storeRatingViews([]).map((v) => v.status)).toEqual(["missing", "missing", "missing"]);
  });

  it("formats a fresh reading", () => {
    const [ios] = storeRatingViews([row("ios")]);
    expect(ios).toMatchObject({
      status: "ok",
      rating: "4.6",
      ratingCount: "1,234",
      change: "▲ 0.1",
      newReviews: "0",
      capturedAt: "2026-11-15T19:00:00+00:00",
      attention: false,
    });
  });

  it("says when a store has no ratings yet, or an unknown count", () => {
    const [ios] = storeRatingViews([
      row("ios", {
        average_rating: null,
        rating_count: null,
        previous_average_rating: null,
        rating_change: null,
      }),
    ]);
    expect(ios).toMatchObject({ rating: "No ratings yet", ratingCount: "—", change: "—" });
  });

  it("shows new reviews with the lowest star, and a change that rounds to zero", () => {
    const [ios] = storeRatingViews([
      row("ios", { new_review_count: 3, lowest_new_review_star: 4, rating_change: 0.02 }),
    ]);
    expect(ios.newReviews).toBe("3 (lowest 4★)");
    expect(ios.change).toBe("0.0");
  });

  it("needs attention for a fresh drop or low-star review, never for a stale one", () => {
    const dropped = row("ios", { average_rating: 4.2, rating_change: -0.3, rating_dropped: true });
    const lowStar = row("macos", {
      new_review_count: 2,
      lowest_new_review_star: 2,
      low_star_review: true,
    });
    const [ios, , macos] = storeRatingViews([dropped, lowStar]);
    expect(ios).toMatchObject({ attention: true, change: "▼ 0.3", rating: "4.2" });
    expect(macos).toMatchObject({ attention: true, newReviews: "2 (lowest 2★)" });

    const [stale] = storeRatingViews([{ ...dropped, stale: true, low_star_review: true }]);
    expect(stale).toMatchObject({ status: "stale", attention: false, rating: "4.2" });
  });

  it("links each store to where its figures can be checked", () => {
    const [ios, android, macos] = storeRatingViews([]);
    expect(ios).toMatchObject({ sourceHref: APP_STORE_URL, sourceLabel: "App Store listing" });
    expect(macos).toMatchObject({
      sourceHref: APP_STORE_URL,
      sourceLabel: "Mac App Store listing",
    });
    expect(android).toMatchObject({
      sourceHref: GOOGLE_PLAY_URL,
      sourceLabel: "Google Play listing",
    });
  });

  it("links the Play Console while the Android app isn't public, as its listing would 404", async () => {
    vi.resetModules();
    vi.doMock("@/lib/store-links", () => ({
      APP_STORE_URL,
      GOOGLE_PLAY_URL,
      GOOGLE_PLAY_PUBLIC: false,
    }));
    const { storeRatingViews: views } = await import("@/lib/metrics/store-ratings");
    expect(views([])[1]).toMatchObject({
      sourceHref: PLAY_CONSOLE_URL,
      sourceLabel: "Play Console",
    });
    expect(PLAY_CONSOLE_URL).toBe("https://play.google.com/console");
  });
});

describe("storeRatingAttentionLine", () => {
  it("names a drop, a low-star review, or both", () => {
    const both = row("ios", {
      average_rating: 4.2,
      rating_change: -0.3,
      rating_dropped: true,
      new_review_count: 2,
      lowest_new_review_star: 1,
      low_star_review: true,
    });
    const [view] = storeRatingViews([both]);
    expect(storeRatingAttentionLine(view, both)).toBe(
      "iOS rating dropped ▼ 0.3 to 4.2; iOS got a 1★ review",
    );
    const dropOnly = { ...both, low_star_review: false };
    expect(storeRatingAttentionLine(view, dropOnly)).toBe("iOS rating dropped ▼ 0.3 to 4.2");
    const lowOnly = { ...both, rating_dropped: false };
    expect(storeRatingAttentionLine(view, lowOnly)).toBe("iOS got a 1★ review");
    expect(storeRatingAttentionLine(view, row("ios"))).toBe("");
  });
});

describe("storeRatingProblems (ADR 0133)", () => {
  it("says which stores are out of date, never read or uncounted, in store order", () => {
    const problems = storeRatingProblems([
      row("macos", { rating_count: null }),
      row("ios", { stale: true, rating_count: null }),
    ]);
    expect(problems.map(storeRatingProblemLine)).toEqual([
      "iOS ratings not updated since 2026-11-15 19:00 UTC",
      "Android ratings have never been read",
      "macOS rating count couldn't be read",
    ]);
  });

  it("finds none in fresh readings, 0 ratings included, or before the job is set up", () => {
    const unrated = { average_rating: null, rating_count: 0 };
    expect(
      storeRatingProblems([row("ios"), row("android", unrated), row("macos", unrated)]),
    ).toEqual([]);
    expect(storeRatingProblems([])).toEqual([]);
  });
});
