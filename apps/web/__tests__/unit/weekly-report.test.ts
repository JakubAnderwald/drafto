import { describe, expect, it } from "vitest";
import {
  buildWeeklyReport,
  isoWeekLabel,
  isoWeekStart,
  NOT_TRACKED_YET,
  STORE_RATINGS_NOT_SET_UP,
  weeklyEmptiedSince,
  weeklySubject,
} from "@/lib/metrics/weekly-report";
import { hostedResourceLabel } from "@/lib/metrics/hosted-usage-readout";
import type { StoreRatingRow } from "@/lib/metrics/rpc-schemas";
import type { ProductMetrics } from "@/lib/metrics/types";
import { emptyMetrics } from "../fixtures/product-metrics";

/** Monday 2026-11-23, 06:00 UTC: the cron's run reporting on 2026-W47. */
const MONDAY = new Date("2026-11-23T06:00:00Z");
const STATS_URL = "https://drafto.eu/admin/stats";

function build(overrides: Partial<ProductMetrics> = {}, now: Date = MONDAY) {
  return buildWeeklyReport({ ...emptyMetrics(), ...overrides }, { now, statsUrl: STATS_URL });
}

const week = (week_start: string, iso_week: string) => ({ week_start, iso_week });

function ratingRow(overrides: Partial<StoreRatingRow> = {}): StoreRatingRow {
  return {
    store: "ios",
    average_rating: 4.6,
    rating_count: 1234,
    new_review_count: 0,
    lowest_new_review_star: null,
    captured_at: "2026-11-22T18:00:00Z",
    previous_average_rating: 4.5,
    previous_rating_count: 1200,
    previous_captured_at: "2026-11-15T18:00:00Z",
    rating_change: 0.1,
    rating_count_change: 34,
    stale: false,
    rating_dropped: false,
    low_star_review: false,
    ...overrides,
  };
}

describe("isoWeekLabel / isoWeekStart", () => {
  it.each([
    ["2026-11-23T06:00:00Z", "2026-W48", "2026-11-23"],
    ["2026-11-22T23:59:59Z", "2026-W47", "2026-11-16"],
    ["2026-11-16T00:00:00Z", "2026-W47", "2026-11-16"],
    // Year boundaries: the ISO year is the year of the week's Thursday.
    ["2027-01-01T12:00:00Z", "2026-W53", "2026-12-28"],
    ["2025-12-29T12:00:00Z", "2026-W01", "2025-12-29"],
    ["2021-01-03T12:00:00Z", "2020-W53", "2020-12-28"],
  ])("%s is %s, starting %s", (iso, label, start) => {
    expect(isoWeekLabel(new Date(iso))).toBe(label);
    expect(isoWeekStart(new Date(iso)).toISOString().slice(0, 10)).toBe(start);
  });
});

describe("weeklyEmptiedSince", () => {
  it("starts on the Sunday 8 days before this ISO week's Monday", () => {
    expect(weeklyEmptiedSince(MONDAY).toISOString()).toBe("2026-11-15T00:00:00.000Z");
    expect(weeklyEmptiedSince(new Date("2026-11-26T15:00:00Z")).toISOString()).toBe(
      "2026-11-15T00:00:00.000Z",
    );
  });

  // metrics_emptied_notes lists a save once it is 24 hours old, so each run covers
  // [since, run - 24h]. Consecutive Monday runs must leave no gap, however late each runs.
  it.each([
    ["both on time", "2026-11-23T06:00:00Z", "2026-11-30T06:00:00Z"],
    ["the first on time, the next 59 minutes late", "2026-11-23T06:00:00Z", "2026-11-30T06:59:00Z"],
    ["the first 59 minutes late, the next on time", "2026-11-23T06:59:00Z", "2026-11-30T06:00:00Z"],
  ])("leaves no gap between consecutive runs: %s", (_label, first, next) => {
    const firstCoversUntil = new Date(first).getTime() - 24 * 3_600_000;
    const nextStartsAt = weeklyEmptiedSince(new Date(next)).getTime();
    expect(nextStartsAt).toBeLessThanOrEqual(firstCoversUntil);
    // ...and starts after the first run's own window began, so nothing is reported forever.
    expect(nextStartsAt).toBeGreaterThan(weeklyEmptiedSince(new Date(first)).getTime());
  });
});

describe("weeklySubject", () => {
  it("names the ISO week", () => {
    expect(weeklySubject("2026-W47", false)).toBe("Drafto weekly metrics — 2026-W47");
  });

  it("appends needs attention", () => {
    expect(weeklySubject("2026-W47", true)).toBe(
      "Drafto weekly metrics — 2026-W47 — needs attention",
    );
  });
});

describe("buildWeeklyReport", () => {
  it("reports the last complete ISO week against the one before", () => {
    const report = build();
    expect(report.isoWeek).toBe("2026-W47");
    expect(report.weekStart).toBe("2026-11-16");
    expect(report.previousIsoWeek).toBe("2026-W46");
    expect(report.subject).toBe("Drafto weekly metrics — 2026-W47");
    expect(report.statsUrl).toBe(STATS_URL);
  });

  it("reports the same week when run by hand mid-week", () => {
    const report = build({}, new Date("2026-11-26T15:00:00Z"));
    expect(report.isoWeek).toBe("2026-W47");
  });

  it("reads each headline by week, ignoring the week in progress", () => {
    const report = build({
      activeUsers: {
        status: "ok",
        data: [
          {
            ...week("2026-11-23", "2026-W48"),
            active_users: 1,
            writers: 1,
            by_client: {},
            week_complete: false,
          },
          {
            ...week("2026-11-16", "2026-W47"),
            active_users: 6,
            writers: 4,
            by_client: {},
            week_complete: true,
          },
          {
            ...week("2026-11-09", "2026-W46"),
            active_users: 5,
            writers: 2,
            by_client: {},
            week_complete: true,
          },
        ],
      },
      writers: {
        status: "ok",
        data: [
          { ...week("2026-11-23", "2026-W48"), writers: 2, by_client: {}, history_complete: true },
          { ...week("2026-11-16", "2026-W47"), writers: 5, by_client: {}, history_complete: true },
          { ...week("2026-11-09", "2026-W46"), writers: 3, by_client: {}, history_complete: true },
        ],
      },
      signups: {
        status: "ok",
        data: [
          { ...week("2026-11-23", "2026-W48"), signups: 9, by_provider: {} },
          { ...week("2026-11-16", "2026-W47"), signups: 3, by_provider: {} },
          { ...week("2026-11-09", "2026-W46"), signups: 1, by_provider: {} },
        ],
      },
    });
    expect(report.headlines.slice(0, 3)).toEqual([
      { kind: "value", label: "Weekly active users", current: "6", previous: "5" },
      // Writers come from metrics_writers (note history), not activity days' writers (4, 2).
      { kind: "value", label: "Weekly writers", current: "5", previous: "3" },
      { kind: "value", label: "Sign-ups", current: "3", previous: "1" },
    ]);
  });

  it("shows a dash for a week the series doesn't have", () => {
    const report = build({
      signups: {
        status: "ok",
        data: [{ ...week("2026-11-16", "2026-W47"), signups: 1_234, by_provider: {} }],
      },
    });
    expect(report.headlines[2]).toEqual({
      kind: "value",
      label: "Sign-ups",
      current: "1,234",
      previous: "—",
    });
  });

  it("says active users are not tracked yet before #821, and still shows writers", () => {
    const report = build({
      activeUsers: { status: "unavailable" },
      writers: {
        status: "ok",
        data: [
          { ...week("2026-11-16", "2026-W47"), writers: 5, by_client: {}, history_complete: true },
        ],
      },
    });
    expect(report.headlines[0]).toEqual({
      kind: "text",
      label: "Weekly active users",
      text: NOT_TRACKED_YET,
    });
    expect(report.headlines[1]).toEqual({
      kind: "value",
      label: "Weekly writers",
      current: "5",
      previous: "—",
    });
  });

  it("says a metric couldn't load and keeps the rest", () => {
    const report = build({
      signups: { status: "error", message: "metrics_signups failed (42501): permission denied" },
    });
    expect(report.headlines[2]).toEqual({
      kind: "text",
      label: "Sign-ups",
      text: "couldn't load: metrics_signups failed (42501): permission denied",
    });
    expect(report.headlines[0].kind).toBe("value");
  });

  it("shows activation for the newest closed cohort beside the one before, as counts", () => {
    const cohort = (
      start: string,
      iso: string,
      signed: number,
      activated: number | null,
      complete: boolean,
    ) => ({
      ...week(start, iso),
      signed_up: signed,
      first_value: signed,
      activated,
      window_complete: complete,
    });
    const report = build({
      activation: {
        status: "ok",
        data: [
          cohort("2026-11-16", "2026-W47", 5, 1, false),
          cohort("2026-11-02", "2026-W45", 3, 1, true),
          cohort("2026-10-26", "2026-W44", 4, 2, true),
        ],
      },
    });
    expect(report.headlines[3]).toEqual({
      kind: "value",
      label: "Activation, cohort 2026-W45",
      current: "1 of 3 (33.3%)",
      previous: "2 of 4 (50%)",
    });
  });

  it("says so when no cohort has closed", () => {
    const report = build();
    expect(report.headlines[3]).toEqual({
      kind: "text",
      label: "Activation, newest closed cohort",
      text: "no cohort has closed yet",
    });
  });

  it("is clear when nothing needs attention", () => {
    const report = build({
      platformLimits: {
        status: "ok",
        data: [{ resource: "database", used_bytes: 100, limit_bytes: 1000, pct: 10, level: "ok" }],
      },
    });
    expect(report.needsAttention).toMatchObject({
      isClear: true,
      emptiedNotes: [],
      moreEmptiedNotes: 0,
      limits: [],
      notes: [],
      emptiedSince: "2026-11-07 08:00 UTC",
    });
    expect(report.limits.lines).toEqual([
      { label: "Database", level: "ok", detail: "0 MB of 0 MB", pct: "10%", stale: false },
    ]);
  });

  it("flags emptied notes by note id only, and limits from 70%, worst first", () => {
    const report = build({
      emptiedNotes: {
        status: "ok",
        data: [
          {
            note_id: "11111111-1111-4111-8111-111111111111",
            user_id: "22222222-2222-4222-8222-222222222222",
            emptied_at: "2026-11-18T10:00:00+00:00",
            client: "mobile-ios",
            chars_before: 1234,
          },
        ],
      },
      platformLimits: {
        status: "ok",
        data: [
          {
            resource: "database",
            used_bytes: 104857600,
            limit_bytes: 524288000,
            pct: 20,
            level: "ok",
          },
          {
            resource: "storage",
            used_bytes: 805306368,
            limit_bytes: 1073741824,
            pct: 75,
            level: "warn",
          },
        ],
      },
      hostedReadings: {
        status: "ok",
        data: [
          {
            provider: "supabase",
            resource: "supabase_egress",
            unit: "GB",
            used: 4.25,
            limit_value: 5,
            pct: 85,
            level: "critical",
            period_from: null,
            period_to: null,
            captured_at: "2026-11-22T19:00:00+00:00",
            stale: false,
          },
        ],
      },
    });

    expect(report.subject).toBe("Drafto weekly metrics — 2026-W47 — needs attention");
    expect(report.needsAttention.isClear).toBe(false);
    expect(report.needsAttention.emptiedNotes).toEqual([
      {
        emptiedAt: "2026-11-18 10:00 UTC",
        client: "mobile-ios",
        charsBefore: "1,234",
        noteId: "11111111-1111-4111-8111-111111111111",
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("22222222-2222-4222-8222-222222222222");
    expect(report.needsAttention.limits.map((l) => [l.label, l.level])).toEqual([
      ["Supabase — Egress", "critical"],
      ["Storage", "warn"],
    ]);
    expect(report.limits.lines.map((l) => `${l.label} ${l.pct}`)).toEqual([
      "Database 20%",
      "Storage 75%",
      "Supabase — Egress 85%",
    ]);
  });

  it("lists the newest 20 emptied notes and counts the rest", () => {
    const notes = Array.from({ length: 23 }, (_, i) => ({
      note_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      user_id: "22222222-2222-4222-8222-222222222222",
      emptied_at: "2026-11-18T10:00:00+00:00",
      client: "web",
      chars_before: 10,
    }));
    const report = build({ emptiedNotes: { status: "ok", data: notes } });
    expect(report.needsAttention.emptiedNotes).toHaveLength(20);
    expect(report.needsAttention.emptiedNotes[0].noteId).toBe(notes[0].note_id);
    expect(report.needsAttention.moreEmptiedNotes).toBe(3);
  });

  it("never reports a failed check as clear", () => {
    const report = build({
      emptiedNotes: { status: "error", message: "metrics_emptied_notes failed: timeout" },
      platformLimits: { status: "unavailable" },
    });
    expect(report.needsAttention.isClear).toBe(false);
    expect(report.subject).toMatch(/needs attention$/);
    expect(report.needsAttention.notes).toEqual([
      "Couldn't check emptied notes: metrics_emptied_notes failed: timeout",
      "Couldn't check platform limits: the function isn't on this database",
    ]);
    expect(report.limits.notes).toEqual(["Supabase limits: not shown, see Needs attention."]);
  });

  it("flags a stale hosting readout and marks stale readings", () => {
    const report = build({
      hostedReadings: {
        status: "ok",
        data: [
          {
            provider: "vercel",
            resource: "vercel_active_cpu",
            unit: "hours",
            used: 1,
            limit_value: 4,
            pct: 25,
            level: "ok",
            period_from: null,
            period_to: null,
            captured_at: "2026-11-08T19:00:00+00:00",
            stale: true,
          },
        ],
      },
    });
    expect(report.needsAttention.notes).toEqual([
      "The weekly hosting-usage readout hasn't run since 2026-11-08 19:00 UTC.",
    ]);
    expect(report.limits.lines[0]).toMatchObject({ detail: "1h of 4h", stale: true });
  });

  it("flags and lists every hosted-usage row, Supabase log ingestion over its limit included", () => {
    const reading = (
      resource: string,
      used: number,
      limit: number,
      pct: number,
      level: "ok" | "warn" | "critical",
    ) => ({
      provider: "supabase" as const,
      resource,
      unit: "GB" as const,
      used,
      limit_value: limit,
      pct,
      level,
      period_from: "2026-10-25",
      period_to: null,
      captured_at: "2026-11-22T19:00:00+00:00",
      stale: false,
    });
    const report = build({
      hostedReadings: {
        status: "ok",
        data: [
          reading("supabase_egress", 1, 5, 20, "ok"),
          reading("supabase_log_ingestion", 1.02, 1, 102, "critical"),
        ],
      },
    });
    // The label comes from the readout's resource registry, which #904 added log ingestion to.
    const label = "Supabase — Log ingestion";
    expect(hostedResourceLabel("supabase_log_ingestion")).toBe(label);
    const line = { label, level: "critical", detail: "1.02 GB of 1 GB", pct: "102%", stale: false };
    expect(report.needsAttention.limits).toEqual([line]);
    expect(report.subject).toMatch(/needs attention$/);
    expect(report.limits.lines.map((l) => l.label)).toEqual([
      hostedResourceLabel("supabase_egress"),
      label,
    ]);
    expect(report.limits.lines[1]).toEqual(line);
  });

  it("notes a hosting readout that failed to load", () => {
    const report = build({ hostedReadings: { status: "error", message: "boom" } });
    expect(report.limits.notes).toEqual(["Hosting usage: not shown, see Needs attention."]);
    expect(report.needsAttention.notes).toEqual(["Couldn't check hosting usage: boom"]);
  });

  it("lists every store's rating in store order, marking stale and missing ones", () => {
    const report = build({
      storeRatings: {
        status: "ok",
        data: [
          ratingRow({ new_review_count: 3, lowest_new_review_star: 4 }),
          ratingRow({
            store: "android",
            average_rating: 4.2,
            rating_count: 56,
            rating_change: -0.2,
            stale: true,
            rating_dropped: true,
          }),
        ],
      },
    });
    expect(report.storeRatings.notes).toEqual([]);
    expect(report.storeRatings.lines).toEqual([
      {
        label: "iOS",
        status: "ok",
        rating: "4.6",
        ratingCount: "1,234",
        change: "▲ 0.1",
        newReviews: "3 (lowest 4★)",
      },
      {
        label: "Android",
        status: "stale",
        rating: "4.2",
        ratingCount: "56",
        change: "▼ 0.2",
        newReviews: "0",
      },
      {
        label: "macOS",
        status: "missing",
        rating: "—",
        ratingCount: "—",
        change: "—",
        newReviews: "—",
      },
    ]);
    // A stale reading's drop isn't flagged, only that it is out of date.
    expect(report.needsAttention.storeRatings).toEqual([
      "Android ratings not updated since 2026-11-22 18:00 UTC",
      "macOS ratings have never been read",
    ]);
    expect(report.needsAttention.isClear).toBe(false);
  });

  it("flags a fresh rating drop and a low-star review, and says so in the subject", () => {
    const report = build({
      storeRatings: {
        status: "ok",
        data: [
          ratingRow({
            average_rating: 4.2,
            rating_change: -0.3,
            new_review_count: 2,
            lowest_new_review_star: 1,
            rating_dropped: true,
            low_star_review: true,
          }),
          ratingRow({ store: "android" }),
          ratingRow({
            store: "macos",
            new_review_count: 1,
            lowest_new_review_star: 2,
            low_star_review: true,
          }),
        ],
      },
    });
    expect(report.needsAttention.isClear).toBe(false);
    expect(report.needsAttention.storeRatings).toEqual([
      "iOS rating dropped ▼ 0.3 to 4.2; iOS got a 1★ review",
      "macOS got a 2★ review",
    ]);
    expect(report.subject).toBe("Drafto weekly metrics — 2026-W47 — needs attention");
  });

  it("notes store ratings that couldn't be read, under Needs attention too", () => {
    const report = build({ storeRatings: { status: "error", message: "boom" } });
    expect(report.storeRatings).toEqual({
      lines: [],
      notes: ["App store ratings couldn't be read: boom"],
    });
    expect(report.needsAttention.notes).toEqual(["Couldn't check app store ratings: boom"]);
    expect(report.needsAttention.isClear).toBe(false);
  });

  it("says store ratings aren't set up when the function is missing, without flagging it", () => {
    const report = build({ storeRatings: { status: "unavailable" } });
    expect(report.storeRatings).toEqual({ lines: [], notes: [STORE_RATINGS_NOT_SET_UP] });
    expect(report.needsAttention.isClear).toBe(true);
  });
});
