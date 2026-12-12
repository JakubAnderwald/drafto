import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The store ratings ingest end to end: the real bearer check, readout schema and row
 * mapping, with only the service-role Supabase client faked. The fake enforces the
 * store_rating_snapshots constraints (20261210000001_store_rating_snapshots.sql), so a
 * readout the schema lets through must also be one the table accepts.
 */

const SECRET = "t".repeat(48);
vi.mock("@/env", () => ({ env: { STORE_RATINGS_SECRET: SECRET } }));

const captureException = vi.fn();
vi.mock("@sentry/nextjs", () => ({ captureException, captureMessage: vi.fn() }));

interface SnapshotRow {
  store: string;
  average_rating: number | null;
  rating_count: number | null;
  new_review_count: number;
  lowest_new_review_star: number | null;
}

const table: { rows: SnapshotRow[]; tables: string[] } = { rows: [], tables: [] };

/** The table's check constraints, as Postgres would apply them. */
function violatesConstraints(row: SnapshotRow): boolean {
  const inRange = (v: number | null, lo: number, hi: number) => v === null || (v >= lo && v <= hi);
  return (
    !["ios", "android", "macos"].includes(row.store) ||
    !inRange(row.average_rating, 1, 5) ||
    !(row.rating_count === null || row.rating_count >= 0) ||
    !(row.new_review_count >= 0) ||
    !inRange(row.lowest_new_review_star, 1, 5) ||
    (row.new_review_count === 0) !== (row.lowest_new_review_star === null)
  );
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (name: string) => ({
      insert: async (rows: SnapshotRow[]) => {
        table.tables.push(name);
        if (rows.some(violatesConstraints)) {
          return { error: { code: "23514", message: "violates check constraint" } };
        }
        table.rows.push(...rows);
        return { error: null };
      },
    }),
  }),
}));

const { POST } = await import("@/app/api/cron/store-ratings/route");

function post(body: unknown, auth = `Bearer ${SECRET}`) {
  return POST(
    new NextRequest("https://drafto.eu/api/cron/store-ratings", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: auth },
    }),
  );
}

// What scripts/store-ratings.mjs posts for a week with a new low review on iOS,
// a quiet week on Android, and a Mac app nobody has rated yet.
const WEEKLY_READOUT = {
  readings: [
    {
      store: "ios",
      averageRating: 4.62,
      ratingCount: 131,
      newReviewCount: 4,
      lowestNewReviewStar: 1,
    },
    {
      store: "android",
      averageRating: 4.4,
      ratingCount: 58,
      newReviewCount: 0,
      lowestNewReviewStar: null,
    },
    {
      store: "macos",
      averageRating: null,
      ratingCount: null,
      newReviewCount: 0,
      lowestNewReviewStar: null,
    },
  ],
};

beforeEach(() => {
  table.rows = [];
  table.tables = [];
  captureException.mockReset();
});

describe("POST /api/cron/store-ratings against a faked table", () => {
  it("stores the weekly readout as one row per store", async () => {
    const res = await post(WEEKLY_READOUT);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ inserted: 3 });
    expect(table.tables).toEqual(["store_rating_snapshots"]);
    expect(table.rows).toEqual([
      {
        store: "ios",
        average_rating: 4.62,
        rating_count: 131,
        new_review_count: 4,
        lowest_new_review_star: 1,
      },
      {
        store: "android",
        average_rating: 4.4,
        rating_count: 58,
        new_review_count: 0,
        lowest_new_review_star: null,
      },
      {
        store: "macos",
        average_rating: null,
        rating_count: null,
        new_review_count: 0,
        lowest_new_review_star: null,
      },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("accepts a readout that covers only some stores", async () => {
    const res = await post({ readings: [WEEKLY_READOUT.readings[1]] });

    expect(res.status).toBe(201);
    expect(table.rows.map((r) => r.store)).toEqual(["android"]);
  });

  it("stores nothing with a wrong secret", async () => {
    const res = await post(WEEKLY_READOUT, `Bearer ${"u".repeat(48)}`);

    expect(res.status).toBe(401);
    expect(table.tables).toEqual([]);
  });

  it("rejects at the schema what the table's constraints would reject", async () => {
    const res = await post({
      readings: [{ ...WEEKLY_READOUT.readings[0], newReviewCount: 0 }],
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Invalid readout: readings\.0\.lowestNewReviewStar/);
    expect(table.tables).toEqual([]);
  });
});
