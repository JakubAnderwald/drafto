# 0133 — Flag Store Ratings That Could Not Be Read

- **Status**: Accepted
- **Date**: 2026-12-28
- **Authors**: Jakub Anderwald (with Claude Code)
- **Amends**: [0118](./0118-weekly-app-store-ratings-readout.md) (a stale reading is now flagged, the stale limit is shorter, and an unrated Android app counts 0)

## Context

The Monday email of 2026-12-28 showed 0 ratings for iOS and macOS but "—" for Android, although no store had any. Play's count comes from its monthly reviews exports, and Google writes none for an app without reviews. The job reported that as an unknown count, so "no ratings" looked like missing data.

Data that really was missing looked fine. When a store can't be read, the job posts nothing for it and the email repeats the last reading. ADR 0118 marks a reading stale after 8 days, but the job runs on Sunday evening and the email goes out on Monday morning. After one missed run the reading is about 7.5 days old, so the email showed it as current. A stale reading was also never listed under Needs attention. The job emails the operator when a run fails, but not when it never starts.

## Decision

1. **0 means none, "—" means unknown.** With no rated row in any reviews export and no Play average, the Android count is 0. With an average or a new review from the live API but no rated row, it is null. The average is the newest one in any monthly overview, because a new month's export can start without one. A listing or download that fails still fails the Android reading, so an unreadable bucket is never reported as 0.
2. **Needs attention lists every store whose ratings can't be relied on**, in the Monday email and on `/admin/stats`: a stale reading, no reading while another store has one, or no count. With no reading for any store, the job was never set up, and nothing is flagged. An old drop or low-star review in a stale reading is still left out.
3. **A reading is stale after 7 days 6 hours** (`20261228000001_store_ratings_stale_after_missed_run.sql`). In a normal week a reading gets at most about 7 days 1.5 hours old. After a missed run it is at least 7 days 11 hours old when the email goes out.

The hosting-usage readout ([0093](./0093-weekly-hosting-usage-readout.md)) keeps its own 8-day limit.

## Consequences

- **Positive**: One missed run shows in the next morning's email, even when the Mac mini was off. "—" now always means something to check.
- **Negative**: If Android's first ratings are star-only and Play's exports leave those out, the count stays unknown and is flagged every week until someone writes a review. The limit is tied to the job's and the email's schedules, so moving either means checking it again.
- **Neutral**: The migration replaces one function with the same signature. No table, row or grant changes.

## Alternatives Considered

- **Show 0 whenever there is no reviews export**: simpler, but it would show 0 beside a real Play average.
- **Post a failure marker for a store that couldn't be read**: it would say why, but it needs a new column and route field, and a run that never started still posts nothing. A reading's age covers both.
- **Work out staleness in the web app from `captured_at`**: no migration, but the function's `stale` flag and the page would then disagree.
