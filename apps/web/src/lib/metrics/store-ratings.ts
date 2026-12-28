import {
  formatNumber,
  formatRating,
  formatRatingChange,
  NOT_AVAILABLE,
} from "@/lib/metrics/format";
import type { StoreRatingRow } from "@/lib/metrics/rpc-schemas";
import { STORE_RATING_STORES, type StoreRatingStore } from "@/lib/metrics/store-ratings-readout";
import { APP_STORE_URL, GOOGLE_PLAY_PUBLIC, GOOGLE_PLAY_URL } from "@/lib/store-links";

/**
 * The app store ratings (ADR 0118) as the Monday email and `/admin/stats` show them: one
 * view per store, always all three, in `STORE_RATING_STORES` order.
 */
export interface StoreRatingView {
  store: StoreRatingStore;
  /** "iOS", "Android", "macOS". */
  label: string;
  /** Where the figures can be checked by hand. */
  sourceHref: string;
  sourceLabel: string;
  /** `missing`: the job hasn't stored a reading for this store yet. */
  status: "ok" | "stale" | "missing";
  /** "4.6", "No ratings yet" (no average), or "—" (no reading). */
  rating: string;
  /** "1,234", or "—" when unknown. */
  ratingCount: string;
  /** "▲ 0.1", "▼ 0.2", "0.0", or "—" without last week's reading. */
  change: string;
  /** "0", "3 (lowest 2★)", or "—" (no reading). */
  newReviews: string;
  /** The reading's ISO `captured_at`, or null when there is none. */
  capturedAt: string | null;
  /** A fresh reading whose rating dropped by 0.2 or more, or that brought a 1★ or 2★ review. */
  attention: boolean;
}

/** The Play Console's start page, linked while `GOOGLE_PLAY_PUBLIC` is false and there is no listing. */
export const PLAY_CONSOLE_URL = "https://play.google.com/console";

interface StoreSource {
  sourceHref: string;
  sourceLabel: string;
}

function sourceOf(store: StoreRatingStore): StoreSource {
  switch (store) {
    case "ios":
      return { sourceHref: APP_STORE_URL, sourceLabel: "App Store listing" };
    case "macos":
      // One App Store listing covers iPhone, iPad and Mac (see store-links.ts).
      return { sourceHref: APP_STORE_URL, sourceLabel: "Mac App Store listing" };
    case "android":
      return GOOGLE_PLAY_PUBLIC
        ? { sourceHref: GOOGLE_PLAY_URL, sourceLabel: "Google Play listing" }
        : { sourceHref: PLAY_CONSOLE_URL, sourceLabel: "Play Console" };
  }
}

function newReviewsOf(row: StoreRatingRow): string {
  if (row.new_review_count === 0 || row.lowest_new_review_star === null) {
    return String(row.new_review_count);
  }
  return `${row.new_review_count} (lowest ${row.lowest_new_review_star}★)`;
}

function viewOf(store: StoreRatingStore, row: StoreRatingRow | undefined): StoreRatingView {
  const base = { store, label: STORE_RATING_STORES[store].label, ...sourceOf(store) };
  if (!row) {
    return {
      ...base,
      status: "missing",
      rating: NOT_AVAILABLE,
      ratingCount: NOT_AVAILABLE,
      change: NOT_AVAILABLE,
      newReviews: NOT_AVAILABLE,
      capturedAt: null,
      attention: false,
    };
  }
  return {
    ...base,
    status: row.stale ? "stale" : "ok",
    rating: row.average_rating === null ? "No ratings yet" : formatRating(row.average_rating),
    ratingCount: formatNumber(row.rating_count, 0),
    change: formatRatingChange(row.rating_change),
    newReviews: newReviewsOf(row),
    capturedAt: row.captured_at,
    attention: !row.stale && (row.rating_dropped || row.low_star_review),
  };
}

/** One view per store, in `STORE_RATING_STORES` order; a store with no reading is `missing`. */
export function storeRatingViews(rows: StoreRatingRow[]): StoreRatingView[] {
  const byStore = new Map(rows.map((row) => [row.store, row]));
  return (Object.keys(STORE_RATING_STORES) as StoreRatingStore[]).map((store) =>
    viewOf(store, byStore.get(store)),
  );
}

/** "iOS rating dropped ▼ 0.3 to 4.2; iOS got a 1★ review": what Needs attention says. */
export function storeRatingAttentionLine(view: StoreRatingView, row: StoreRatingRow): string {
  const parts: string[] = [];
  if (row.rating_dropped) {
    parts.push(
      `${view.label} rating dropped ${formatRatingChange(row.rating_change)} to ${formatRating(row.average_rating)}`,
    );
  }
  if (row.low_star_review && row.lowest_new_review_star !== null) {
    parts.push(`${view.label} got a ${row.lowest_new_review_star}★ review`);
  }
  return parts.join("; ");
}
