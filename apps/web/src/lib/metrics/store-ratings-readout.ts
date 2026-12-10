import { z } from "zod";

/**
 * The store ratings readout (ADR 0118): what the Mac mini's weekly read of App Store
 * Connect and Google Play posts to `/api/cron/store-ratings`.
 *
 * The store list matches `store_rating_snapshots`' check constraint
 * (20261210000001_store_rating_snapshots.sql); change both together.
 */
export const STORE_RATING_STORES = {
  ios: { label: "iOS" },
  android: { label: "Android" },
  macos: { label: "macOS" },
} as const;

export type StoreRatingStore = keyof typeof STORE_RATING_STORES;

const STORE_NAMES = Object.keys(STORE_RATING_STORES) as [StoreRatingStore, ...StoreRatingStore[]];

const star = z.number().int().min(1).max(5);

const readingSchema = z
  .object({
    store: z.enum(STORE_NAMES),
    // Null while the store has no ratings yet.
    averageRating: z.number().finite().min(1).max(5).nullable(),
    ratingCount: z.number().int().nonnegative().nullable(),
    // Reviews written in the last seven days, and the lowest star among them.
    newReviewCount: z.number().int().nonnegative(),
    lowestNewReviewStar: star.nullable(),
  })
  .strict()
  .refine((r) => r.newReviewCount > 0 === (r.lowestNewReviewStar !== null), {
    message: "lowestNewReviewStar is set exactly when newReviewCount is above 0",
    path: ["lowestNewReviewStar"],
  });

/** One readout: up to one reading per store. */
export const storeRatingsReadoutSchema = z
  .object({ readings: z.array(readingSchema).min(1).max(STORE_NAMES.length) })
  .strict()
  .refine((b) => new Set(b.readings.map((r) => r.store)).size === b.readings.length, {
    message: "each store may appear once",
    path: ["readings"],
  });

export type StoreRatingsReadout = z.infer<typeof storeRatingsReadoutSchema>;

/** The table rows a readout becomes (`captured_at` is the insert time). */
export function toSnapshotRows(readout: StoreRatingsReadout) {
  return readout.readings.map((r) => ({
    store: r.store,
    average_rating: r.averageRating,
    rating_count: r.ratingCount,
    new_review_count: r.newReviewCount,
    lowest_new_review_star: r.lowestNewReviewStar,
  }));
}
