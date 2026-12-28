# 0118 — Weekly App Store Ratings Readout from the Store APIs on the Mac Mini

- **Status**: Accepted
- **Date**: 2026-12-10
- **Authors**: Jakub Anderwald (with Claude Code)
- **Amends**: [0093](./0093-weekly-hosting-usage-readout.md) (a second weekly readout fed from outside the database, this time by a plain node job with no browser), [0075](./0075-product-metrics-as-service-role-sql-functions.md) (`metrics_store_ratings()`, another metric fed from outside the database)

> **Amended by [ADR-0133](./0133-flag-store-ratings-that-could-not-be-read.md)** (2026-12-28): a reading is stale after 7 days 6 hours, Needs attention lists stale, never-read and uncounted stores, and an Android app with no reviews export and no average counts 0 ratings.

## Context

Drafto ships on the App Store (iPhone and iPad), the Mac App Store and Google Play. Nothing in Drafto showed how the apps are rated, so a falling average or a 1★ review went unnoticed until someone opened App Store Connect or the Play Console by hand (#984).

The figures sit in four places, none of which Vercel can reach without a new credential:

- **Apple's average and count** per storefront are public, through the iTunes lookup API, one request per storefront (about 175), rate-limited to about 20 a minute. No storefront-wide total exists.
- **Apple's reviews** (rating and date) come from the App Store Connect API, which needs a signed JWT from an API key. Every ASC API key that can read reviews can also write: there is no read-only role for this.
- **Play's average** is in the Play Console's monthly ratings export, a CSV in the developer account's Cloud Storage bucket. **Play's reviews of the last week** come from the Android Publisher API's `reviews.list`. Both need the Play service account, which can also publish releases.
- **The public Play listing** shows an average only once enough people have rated the app, differs by country, and Drafto isn't public on Play yet (`GOOGLE_PLAY_PUBLIC = false`).

The Mac mini already holds an ASC key and the Play service account for the Fastlane release lanes.

## Decision

Once a week, Sunday at 19:00 on the Mac mini, a node job reads the ratings from the store APIs and posts store-level aggregates to Drafto. Drafto stores them and shows them in the Monday email and on `/admin/stats`, next to the hosting-usage readout of ADR 0093.

1. **Storage** (`20261210000001_store_rating_snapshots.sql`).
   - `public.store_rating_snapshots` holds one row per store and run: the average, the rating count, the new reviews in the 7 × 24 hours before the run and the lowest star among them. RLS is on with no policies, and only `service_role` may select or insert.
   - `metrics_store_ratings()` returns each store's newest reading beside the previous week's (its newest reading 6 to 14 days earlier), the change, and three flags: `stale` (over 8 days old), `rating_dropped` (down 0.2★ or more, on unrounded averages) and `low_star_review` (a new review of 1★ or 2★). It follows ADR 0075: `SECURITY INVOKER`, a pinned `search_path`, service role only.
2. **Ingest** (`POST /api/cron/store-ratings`).
   - Its own bearer secret, `STORE_RATINGS_SECRET`, compared in constant time by the same helper as the hosted-usage route. That secret can only insert rating snapshots.
   - A strict zod body: one to three readings, each store at most once, plausible values, no extra fields, and no room for review text or names.
3. **Display.** `loadProductMetrics()` reads the function. The Monday email gets an "App store ratings" section after the headline numbers, and `/admin/stats` one between Needs attention and Platform limits, with a link to each store's source. Needs attention lists a fresh drop or low-star review. A stale reading is marked, never flagged.
4. **The job** (`scripts/store-ratings.mjs` and `scripts/lib/store-ratings/`), run by a launchd agent the operator loads:
   - It reuses the existing ASC key and Play service account, read from paths in `~/drafto-secrets/store-ratings.env` (mode 600, refused if looser). No write-capable credential goes anywhere new: nothing is copied to Vercel, and neither credential leaves the Mac mini.
   - It sends only `GET` requests to App Store Connect and the Android Publisher API. Its Cloud Storage token is scoped `devstorage.read_only`.
   - It keeps only aggregates: average, count, how many new reviews, the lowest star. Review text and reviewer names are dropped as each response is read, and are never stored, logged or posted.
   - A failed run emails the operator through the existing toolchain-health mail path. `--dry-run` prints the readings and posts nothing.

## Consequences

- **Positive**:
  - A falling rating or a 1★ review shows up in the Monday email, without opening either console.
  - No new service, no paid plan and no new write-capable credential: the job reuses keys the Mac mini already holds, and the only new secret can do nothing but insert a rating row.
  - No browser session: unlike ADR 0093, the job is plain HTTPS against documented APIs, so it has no guard to keep safe.
- **Negative**:
  - The figures are up to a week old, and Apple's lookup lags about a day behind the store.
  - Apple's average is a count-weighted mean of about 175 storefront figures, which takes about 20 minutes a run at the lookup's rate limit. If Apple pools the iOS and Mac figures for the shared app record (6760675784), the two rows read the same.
  - The ASC key and the Play service account can write. The job's safety rests on its code sending only reads, which its tests pin, not on the credentials.
  - Play's API reports an edited review as new, and a late or missed run can drop or double count a review near the edge of the 7-day window.
- **Neutral**:
  - A second web-only, service-role table outside the shared `Database` type, cast in the route as ADR 0093's is.
  - The privacy policy doesn't change: the job stores store-level aggregates about the app, not data about Drafto's users, and review text and names never reach Drafto.

## Alternatives Considered

- **A Vercel cron** calling the store APIs: no Mac mini job, but both write-capable credentials (the ASC key and the Play service account) would have to live in Vercel's environment. Rejected.
- **A browser readout of the Play Console**, as ADR 0093 does for the usage dashboards: it would run in a signed-in session with full control of the developer account. ADR 0093 left a dedicated Chrome profile as the precondition for widening the browser runner, and that profile doesn't exist. The APIs give the same figures without a browser. Rejected.
- **Scraping the public Play listing**: no credential, but the average differs by country, is hidden until enough people have rated, and Drafto isn't public on Play yet. Rejected.
- **A new read-only ASC key or service account**: App Store Connect has no read-only role that can read reviews, and a narrower Play role still lives on the same service account. A second credential would add a secret without removing a write path.
