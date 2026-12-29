import { describe, expect, it } from "vitest";
import {
  STORE_RATING_STORES,
  storeRatingsReadoutSchema,
  toSnapshotRows,
} from "@/lib/metrics/store-ratings-readout";

const IOS = {
  store: "ios",
  averageRating: 4.6,
  ratingCount: 120,
  newReviewCount: 3,
  lowestNewReviewStar: 2,
};

function parses(readings: unknown) {
  return storeRatingsReadoutSchema.safeParse({ readings }).success;
}

describe("store ratings readout", () => {
  it("knows the three stores the table allows, in display order", () => {
    expect(Object.entries(STORE_RATING_STORES)).toEqual([
      ["ios", { label: "iOS" }],
      ["android", { label: "Android" }],
      ["macos", { label: "macOS" }],
    ]);
  });

  it("accepts a full readout, a store without ratings yet and a quiet week", () => {
    expect(
      parses([
        IOS,
        {
          store: "android",
          averageRating: null,
          ratingCount: null,
          newReviewCount: 0,
          lowestNewReviewStar: null,
        },
        {
          store: "macos",
          averageRating: 5,
          ratingCount: 0,
          newReviewCount: 0,
          lowestNewReviewStar: null,
        },
      ]),
    ).toBe(true);
  });

  it("accepts the rating and star bounds", () => {
    expect(parses([{ ...IOS, averageRating: 1, lowestNewReviewStar: 1 }])).toBe(true);
    expect(parses([{ ...IOS, averageRating: 5, lowestNewReviewStar: 5 }])).toBe(true);
  });

  it.each([
    ["no readings", []],
    ["four readings", [IOS, { ...IOS, store: "android" }, { ...IOS, store: "macos" }, IOS]],
    ["an unknown store", [{ ...IOS, store: "windows" }]],
    ["a store twice", [IOS, { ...IOS, averageRating: 4 }]],
    ["a rating below 1", [{ ...IOS, averageRating: 0.9 }]],
    ["a rating above 5", [{ ...IOS, averageRating: 5.1 }]],
    ["a non-finite rating", [{ ...IOS, averageRating: Number.POSITIVE_INFINITY }]],
    ["a lowest star of 0", [{ ...IOS, lowestNewReviewStar: 0 }]],
    ["a lowest star of 6", [{ ...IOS, lowestNewReviewStar: 6 }]],
    ["a fractional lowest star", [{ ...IOS, lowestNewReviewStar: 2.5 }]],
    ["a lowest star without reviews", [{ ...IOS, newReviewCount: 0, lowestNewReviewStar: 1 }]],
    ["reviews without a lowest star", [{ ...IOS, newReviewCount: 2, lowestNewReviewStar: null }]],
    ["a fractional rating count", [{ ...IOS, ratingCount: 12.5 }]],
    ["a negative rating count", [{ ...IOS, ratingCount: -1 }]],
    ["a fractional review count", [{ ...IOS, newReviewCount: 1.5 }]],
    ["a negative review count", [{ ...IOS, newReviewCount: -1, lowestNewReviewStar: null }]],
    ["a missing field", [{ store: "ios", averageRating: 4, ratingCount: 1, newReviewCount: 0 }]],
    ["an extra key on a reading", [{ ...IOS, note: "x" }]],
    ["a rating as a string", [{ ...IOS, averageRating: "4.6" }]],
  ])("rejects %s", (_name, readings) => {
    expect(parses(readings)).toBe(false);
  });

  it("rejects an extra key on the body", () => {
    expect(storeRatingsReadoutSchema.safeParse({ readings: [IOS], source: "x" }).success).toBe(
      false,
    );
  });

  it("maps readings to snapshot rows", () => {
    expect(
      toSnapshotRows({
        readings: [
          {
            store: "ios",
            averageRating: 4.6,
            ratingCount: 120,
            newReviewCount: 3,
            lowestNewReviewStar: 2,
          },
          {
            store: "android",
            averageRating: null,
            ratingCount: null,
            newReviewCount: 0,
            lowestNewReviewStar: null,
          },
        ],
      }),
    ).toEqual([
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
});
