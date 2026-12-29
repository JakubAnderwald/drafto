# Product metrics

**Status:** shipped (steps 1 to 3 of 4) **Updated:** 2026-12-10

## What it is

Drafto's own usage numbers (sign-ups, activation, weekly writers, weekly active users, retention, silently emptied notes, depth of use and the Supabase Free plan limits) computed inside Postgres as SQL functions that only the service role can call. `pnpm users:stats` prints them in the terminal. Later steps of the rollout reuse the same functions: the `/admin/stats` page (step 3) and the [Monday email](#the-monday-email) (step 4). Every caller reads the same SQL, so no caller re-implements a definition.

The functions work from metadata only: timestamps, character counts, client tags and the days a user opened Drafto. None of them returns note text, titles or notebook names.

Two readings come from outside the database, posted once a week by the Mac mini: the [hosting usage](#hosting-usage-egress-vercel) and the [app store ratings](#app-store-ratings).

## Current state

- Step 1 ([#820](https://github.com/JakubAnderwald/drafto/issues/820)), two migrations: `note_text_chars(jsonb)`, then the exclusion table, three helpers and the six metric functions.
- Step 2 ([#821](https://github.com/JakubAnderwald/drafto/issues/821)), two more migrations. The first adds [activity days](#activity-days-usage_daily) (`usage_daily`, written through `record_activity` and filled in by the [nightly rollup](#nightly-rollup-rollup_usage_daily)), `metrics_active_users`, `metrics_retention` and the per-user helper `metrics_cohort_activation`, and re-creates `metrics_activation` over that helper. The second schedules the rollup with pg_cron. Every client records activity days: web, iOS, Android, macOS and MCP ([ADR-0088](../adr/0088-activity-days-instead-of-event-analytics.md)).
- `scripts/user-stats.mjs` (`pnpm users:stats`) calls the eight metric functions read-only and prints one table per metric, or JSON.
- Step 3 ([#822](https://github.com/JakubAnderwald/drafto/issues/822)): the [`/admin/stats` page](#the-adminstats-page), and the web [data loader](#web-data-loader-appswebsrclibmetrics) behind it (`apps/web/src/lib/metrics/`). The loader reads all eight functions, `metrics_active_users` and `metrics_retention` included.
- Step 4 ([#823](https://github.com/JakubAnderwald/drafto/issues/823)): the [Monday email](#the-monday-email) to every admin, sent by a Vercel cron through Resend, from the same loader.
- [#984](https://github.com/JakubAnderwald/drafto/issues/984): [app store ratings](#app-store-ratings) for iOS, Android and macOS, read weekly on the Mac mini and shown in the Monday email and on `/admin/stats` ([ADR-0118](../adr/0118-weekly-app-store-ratings-readout.md)).

## Excluded accounts

Every metric except the platform limits leaves out two groups of users:

- admins (`profiles.is_admin = true`);
- the users listed in `public.metrics_excluded_users (user_id, reason)`.

The migration seeds that table, by email, with the shared test and store-review accounts that exist in the project: `e2e-test@drafto.eu`, `googleplay-test@drafto.eu` and `appreview@drafto.eu`. On prod, the E2E and Play test accounts own 440 of the 453 notebooks, so leaving them in would swamp every total. To exclude another account, insert its id with the service role (SQL editor or PostgREST):

```sql
insert into public.metrics_excluded_users (user_id, reason)
values ('<user id>', '<why>');
```

The rule lives in one place, `metrics_excluded_user_ids()`, and every per-user metric reads it. Deleting a user removes their row (`on delete cascade`).

## Activity days (`usage_daily`)

A row says that the user opened Drafto on that UTC day on that client. Nothing else is recorded: no note, title, screen, action or duration ([ADR-0088](../adr/0088-activity-days-instead-of-event-analytics.md)).

| Column            | Meaning                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `user_id`         | The user. References `auth.users` with `on delete cascade`, so deleting the account deletes the rows.                                                                                                                                                                                                                                                                    |
| `day`             | The UTC date. Indexed.                                                                                                                                                                                                                                                                                                                                                   |
| `client`          | One of the five `x-drafto-client` tags ([ADR-0023](../adr/0023-per-request-client-tagging.md)): `web`, `mobile-ios`, `mobile-android`, `desktop-macos`, `web-mcp`. The check constraint `usage_daily_client_check` mirrors `DRAFTO_CLIENT_TAGS` in `packages/shared/src/constants.ts`, and `packages/shared/__tests__/client-tags-drift.test.ts` fails when they differ. |
| `content_changes` | That day's content changes from that client, filled by the [nightly rollup](#nightly-rollup-rollup_usage_daily). 0 until then.                                                                                                                                                                                                                                           |

The primary key is `(user_id, day, client)`: one row per user, day and client, however often the user opens Drafto.

### Who writes it

| Client                                          | When                                                                                                                                                                                   | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web`                                           | When the signed-in app shell mounts, whenever the tab becomes visible or gets focus again, and at midnight UTC while the tab is in front; at most once per browser session per UTC day | `ActivityPing` in `apps/web/src/app/(app)/layout.tsx` (hook: `useActivityPing`) calls `record_activity([today], 'web')` after render, never awaited. The `sessionStorage` key `drafto:activity-day:<user id>` holds the latest day recorded for that user (one key per user, never moved back to an earlier day) and is written only after a successful call, so a failed ping is tried again on the next mount or return to the tab. A day the server's date hadn't reached yet (the device clock runs ahead) isn't marked, so it is sent again. A marker for a day after today, written when the server's date couldn't be read, is forgotten once the clock goes back, so the day is sent when it really comes. A failure is a Sentry warning, at most once per page load. |
| `mobile-ios`, `mobile-android`, `desktop-macos` | After each successful sync, with every UTC day the app was opened since the last ping                                                                                                  | A queue of days in WatermelonDB's `localStorage`, at most 30, sent through `record_activity` ([offline sync → Activity ping](./offline-sync.md#activity-ping)). A failed ping never fails the sync and is retried by the next one. A device with mobile's fallback tag `mobile` (neither iOS nor Android) never pings.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `web-mcp`                                       | Each authenticated MCP tool call (`tools/call`), after the response is sent. The handshake and `tools/list`, which an assistant sends whenever a session starts, don't count           | The MCP route has no `auth.uid()`: it authenticates by API key and queries as the service role. So `recordMcpActivity` upserts `(user, today, 'web-mcp')` itself, ignoring duplicates ([MCP server → Auth model](./mcp-server.md#auth-model)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| any of the five                                 | The nightly rollup                                                                                                                                                                     | Creates a client's row for a day when the user overwrote a note from it but no ping arrived that day, once tracking has started.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The clients share the day logic from `packages/shared/src/activity/`: `utcDay()`, the queue helpers (at most `ACTIVITY_QUEUE_MAX_DAYS` = 30 days, newest kept) and `recordActivity()`, which sends at most `RECORD_ACTIVITY_MAX_DAYS` = 31 valid days, makes no call with nothing to send, and never throws. When `record_activity` adds fewer rows than days sent, `recordActivity()` asks `get_server_time` for the server's date and reports only the days up to it as sent, so a day sent early by a device clock running ahead (the server drops it as a future day) is sent again.

### Who can read it

Nobody but the service role. RLS is on with no policies, and `anon` and `authenticated` have no privileges on the table, so a user can't read it, not even their own rows, and can't write it directly. `service_role` has `select`, `insert`, `update` and `delete`: the metrics read the table, and the MCP route writes it.

### `record_activity(p_days date[], p_client text)`

The only way in for signed-in clients. `SECURITY DEFINER` with `set search_path = public, pg_catalog`; `execute` is granted to `authenticated` only and revoked from `public`, `anon` and `service_role`. It writes rows only for `auth.uid()`:

- No signed-in user: error `42501`.
- `p_client` null or not one of the five tags: `22023`, `unknown client tag: …`.
- More than 31 elements in `p_days`: `22023`, `at most 31 days per call, got …`.
- Null or empty `p_days`: returns 0 and writes nothing.
- A user who isn't approved yet (`is_approved()`): returns 0 and writes nothing, after the checks above. Mobile syncs, and so pings, while a user waits for approval; the other clients never reach the ping for such a user. Returning 0 rather than an error makes the client drop those days instead of re-sending them once the user is approved.
- Drops null elements, days after today (UTC), days more than 30 days before today, and duplicates.
- Inserts `on conflict (user_id, day, client) do nothing`, and returns the number of new rows.

## Nightly rollup (`rollup_usage_daily`)

The pg_cron job `rollup-usage-daily` runs `public.rollup_usage_daily()` at 00:30 UTC every day. Without an argument it rolls up the previous UTC day. For that day:

1. It sets `content_changes` to 0 on every row of the day.
2. It counts the day's content overwrites (`note_content_history` rows archived that UTC day) per user and `archived_by`, for the five tags, and sets that client's row to the count. When the client never pinged that day, it creates the row, as long as the user still exists and tracking has started: `usage_daily` holds a row, anyone's, on that day or earlier. So the table's oldest day, where [retention](#retention-when-a-value-is-null) starts counting, is never a day before the first ping. A run for an earlier day, such as the first cron run after the migration, creates nothing.
3. It counts each user's untagged work that day: overwrites whose `archived_by` is null or another tag, and notes created that day, of any size. It adds the count to the user's row for the day whose client comes first in the order `web`, `mobile-ios`, `mobile-android`, `desktop-macos`, `web-mcp`, including a row step 2 created. A user with no row that day loses it.
4. It deletes every row whose day is more than 13 months before today (UTC).

It returns the number of the day's rows with `content_changes > 0`. It raises `22023` on a null day, or a day more than 29 days before today (UTC). It's `SECURITY DEFINER` with the same pinned `search_path`, and only `service_role` may execute it.

Because step 1 resets the day before steps 2 and 3 count it, a rerun gives the same result instead of adding up. Each run first takes a transaction-level advisory lock keyed to its day, so a rerun started while the nightly job is still on that day waits for it instead of adding to the rows the job is filling. To redo a day after a failed run, run it as the service role (SQL editor), on prod only after an explicit yes:

```sql
select public.rollup_usage_daily('2026-11-12');
```

Only a day from the last 29 days can be redone, and the function refuses an older one. The history retention deletes overwrites 30 days after they were archived, so after step 1 reset an older day, a rerun would count less than the first run did. To see the last runs:

```sql
select status, return_message, start_time
from cron.job_run_details
where jobid = (select jobid from cron.job where jobname = 'rollup-usage-daily')
order by start_time desc
limit 5;
```

## Definitions

Shared terms:

- **Text characters**: `note_text_chars(content)`, the summed `char_length` of every string-valued `text` key anywhere in the editor JSON (BlockNote blocks, nested `children`, links, table cells, TipTap nodes). Ids, props, styles, marks and URLs don't count. Null content is 0.
- **A version** of a note: each overwritten version in `note_content_history` (its `content`, saved at `content_updated_at`) and the note's current `content` (saved at `updated_at`).
- **A write**, from `metrics_write_events(p_from, p_to)`:
  - a content overwrite: a `note_content_history` row, at its `archived_at`, by its `archived_by` client tag ([ADR-0023](../adr/0023-per-request-client-tagging.md)). Any size counts.
  - a new note whose first version holds 50 or more characters, at its `created_at`. The first version is the note's oldest history row, or its current content when it was never overwritten. Inserts carry no client tag, so these count as `untagged`, including notes created offline on mobile or desktop and pushed by sync.
- **Untagged**: a write with no `x-drafto-client` tag.
- **An activity day**: a `usage_daily` row, saying the user opened Drafto on that UTC day on that client ([Activity days](#activity-days-usage_daily)).
- **Weeks** are ISO weeks, Monday 00:00 UTC to the next Monday. Days are UTC dates.
- **MB** is 1024 × 1024 bytes and GB is 1024³ bytes.

Writes (`metrics_write_events`, behind writers and depth) never come from `notes.updated_at`: title, trash and notebook changes move it too, and on Oct 31 six notes got a new `updated_at` in the same minute with no content change. Activation is the exception, by its definition: it dates a note's current version by `updated_at` (see Caveats).

| Function                                    | Returns                                                                                                                                                                        | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metrics_signups(p_weeks)`                  | per week: `week_start`, `iso_week`, `signups`, `by_provider` (jsonb)                                                                                                           | New accounts (`auth.users.created_at`) per week for the last `p_weeks` weeks, this one included, split by `raw_app_meta_data->>'provider'` (`email`, `google`, `apple`, …; `unknown` when missing). Weeks with none show 0.                                                                                                                                                                                                                                                                                                                                                                          |
| `metrics_activation(p_weeks)`               | per sign-up-week cohort: `week_start`, `iso_week`, `signed_up`, `first_value`, `activated`, `window_complete`                                                                  | **First value**: a version of 50+ characters saved within 14 days of sign-up. **Activated** (Drafto's one activation definition, decided Nov 11): such versions saved on 2+ distinct UTC days within those 14 days. `activated` is `null` once the cohort's last window (week start + 21 days) ended more than 30 days ago, beyond the history retention. `window_complete` is false while a member's window is still open, so the counts can still grow.                                                                                                                                            |
| `metrics_writers(p_weeks)`                  | per week: `week_start`, `iso_week`, `writers`, `by_client` (jsonb), `history_complete`                                                                                         | Distinct users with a write in the week, and the same count per client tag (`web`, `mobile-ios`, `mobile-android`, `desktop-macos`, `web-mcp`, `untagged`, and any other tag seen). A user who wrote from two clients counts once in `writers` and once under each client. `history_complete` is false for weeks that started more than 30 days ago.                                                                                                                                                                                                                                                 |
| `metrics_active_users(p_weeks)`             | per week: `week_start`, `iso_week`, `active_users`, `writers`, `by_client` (jsonb), `week_complete`                                                                            | **Weekly active users**: distinct users with an activity day (any client) in the week, for the last `p_weeks` weeks, this one included, oldest first. **Writers**: those of them with `content_changes > 0` on a row that week. `by_client`: distinct active users per client tag (`{}` when none); a user active on two clients counts once in `active_users` and once under each client. `week_complete` is true once the week has ended (week start + 7 days ≤ today, UTC). Weeks with none show 0. Not the same count as `metrics_writers` (see [Caveats](#caveats-active-users-and-retention)). |
| `metrics_retention(p_weeks)`                | per sign-up-week cohort: `week_start`, `iso_week`, `activated`, `active_week1`, `pct_week1`, `active_week4`, `pct_week4`                                                       | `activated` is `metrics_activation`'s count for the cohort, null when that is null. **Week 1**: the cohort's activated users with an activity day (any client) 7 to 13 days after their sign-up day, both ends included. **Week 4**: 28 to 34 days after. The sign-up day is the UTC date of sign-up. `pct_week1` and `pct_week4` are `round(100.0 × active / activated, 1)`. The [null cases](#retention-when-a-value-is-null) are below.                                                                                                                                                           |
| `metrics_emptied_notes(p_since[, p_as_of])` | per note: `note_id`, `user_id`, `emptied_at`, `client`, `chars_before`                                                                                                         | The silent-emptying detector. A note is listed when it isn't trashed, its current text is 0 characters, and its last version with any text held 200+ characters. The save that replaced that version emptied it: `emptied_at` is that history row's `archived_at`, `client` its `archived_by` (`untagged` when null), `chars_before` its size. Every version since has had no text. Listed once that save is at least 24 hours old and happened at or after `p_since`. A refilled or trashed note isn't listed.                                                                                      |
| `metrics_depth()`                           | one row: `writers`, the median and maximum of live notes, notebooks and attachment MB, and `pct_with_attachment`, `pct_with_api_key`, `pct_with_mcp_write`, `pct_multi_client` | Over users with a write in the last 30 days: live (untrashed) notes, notebooks, and attachment MB (`attachments.file_size`), each as median and maximum. Then the percentage of them with any attachment, with an unrevoked API key, with a `web-mcp` overwrite, and with overwrites from 2 or more tagged clients. With no writers, the medians and percentages are null.                                                                                                                                                                                                                           |
| `metrics_platform_limits()`                 | per resource: `resource`, `used_bytes`, `limit_bytes`, `pct`, `level`                                                                                                          | `database`: `pg_database_size(current_database())` against 500 MB. `storage`: the summed `metadata->>'size'` of `storage.objects` in the `attachments` bucket against 1 GB. Levels: `ok` below 70%, `warn` from 70%, `critical` from 85%. The limits are constants in the function, from [Supabase pricing](https://supabase.com/pricing). Project-wide, so nobody is excluded.                                                                                                                                                                                                                      |

Helpers, also service-role only: `note_text_chars(content)`, `metrics_excluded_user_ids()`, `metrics_week_starts(p_weeks)` (rejects `p_weeks` outside 1–520 with `22023`), `metrics_write_events(p_from, p_to)` and `metrics_cohort_activation(p_weeks)`.

`metrics_cohort_activation(p_weeks)` returns one row per non-excluded user who signed up in the last `p_weeks` ISO weeks: `user_id`, `week_start`, `signed_up_at`, and `first_value` and `activated` as booleans, defined as in `metrics_activation`. `metrics_activation` is an aggregate over it, with the same columns and results as in step 1, and `metrics_retention` reads it too, so activation is defined in one place.

`metrics_emptied_notes` takes `p_as_of` (default `now()`) only so a test can move the 24-hour cutoff: history rows come from a trigger at `now()`, so a test can't backdate an emptying save. Callers leave it out. The note's state is always read as of now.

### Retention: when a value is null

`active_week1` or `active_week4` is null, and its `pct_` column with it, when:

- `activated` is null: the cohort is too old for the 30-day history, 51 days after its week start (see `metrics_activation`);
- the window is still open for a member of the cohort: week 1 until 20 days after the week start, week 4 until 41 days after it, because the last member can sign up on the Sunday;
- the window started before tracking did: the week start + 7 days (week 1) or + 28 days (week 4) is before the oldest `usage_daily` day, or the table is empty.

A `pct_` column is also null when `activated` is 0.

So week 4 can be read for only about 10 days per cohort: from 41 days after its week start, when the last window has closed, to 51 days, when `activated` turns null. With the default 8 weeks, that is usually the cohort from six weeks before the current one.

### Caveats

- **History is kept 30 days** (`cleanup_note_content_history`, [ADR-0022](../adr/0022-note-content-history.md)). For older weeks, overwrites are gone: `activated` turns null and `first_value` becomes a lower bound. `writers` can be off in either direction there (`history_complete` marks those weekly rows). A purged overwrite no longer counts, which lowers it. And once a note's first version is purged, its oldest surviving version stands in for it, so a note created with fewer than 50 characters and filled in a later week can count as a new-note write in the week it was created, which raises it. A cohort 30 to 51 days old can still show a lower bound for `activated`, because versions saved early in its window may already be purged. The emptying detector can't see a note whose last version with text was archived more than 30 days ago.
- **Activation dates versions by `updated_at`, which isn't only a content save.** A note's current version is dated by `notes.updated_at`, and a history version by `content_updated_at`, the overwritten row's `updated_at`. A rename, a notebook move, trashing or restoring all move `updated_at`. So such a change on a later day inside the 14 days adds a second activation day (an overcount: a user who wrote on one day can count as activated), and one after the 14 days moves the current version out of the window (an undercount of first value and activation). A bulk touch like Oct 31's would mark every cohort member with a 50+ character note as activated. This follows the issue's definition of a version; dating versions by `archived_at` instead would be a definition change. Writers and depth count on `archived_at` and `created_at` and aren't affected.
- **"Still empty" means now**: a note emptied and later refilled, even after 24 hours, isn't listed.
- **Storage objects without a numeric `metadata.size`** count as 0.

### Caveats: active users and retention

- **Counting starts the day step 2 ships, with no backfill.** Earlier weeks show 0 active users rather than null, and the first week is partial. Retention windows that started before the first row are null. Weeks more than 13 months back read 0 too once the rollup has deleted their rows, so read a 0 week against those two dates before taking it as "nobody opened Drafto".
- **The native apps are counted only once users update.** A build from before step 2 never pings. Its user shows up only on days they save a change to an existing note from it, because the rollup creates a client's row for a tagged overwrite. Web and MCP count from the deploy.
- **The rollup's attribution is a definition choice.** A tagged overwrite counts on that client's row, and creates the row when no ping arrived that day. Untagged work (notes created that day, and overwrites with no tag or another tag such as `web-cron`) is added to the user's row for that day whose client comes first in the order `web`, `mobile-ios`, `mobile-android`, `desktop-macos`, `web-mcp`, and is dropped when the user has no row that day. That includes a native ping that failed that day and got through on a later one: its row arrives after the night's rollup, with `content_changes` 0. Rerun the rollup for that day to count it ([Nightly rollup](#nightly-rollup-rollup_usage_daily)).
- **Work counts on the day the server receives it.** The rollup reads only the previous UTC day, and never adds to an older one. An overwrite is dated by its `archived_at` and a new note by its `created_at`, both set by the server when sync pushes them, so work done offline counts on the day it syncs.
- **Writers lag a day.** Today's `content_changes` are filled at 00:30 UTC tomorrow, so the current week's `writers` doesn't include today yet.
- **`metrics_active_users.writers` isn't `metrics_writers.writers`.** `metrics_writers` counts write events from the 30-day history: any overwrite, and new notes of 50+ characters. `content_changes` counts new notes of any size, drops untagged work of a user with no row that day, and is kept 13 months. Expect the two to differ.
- **Days are UTC days.** In Warsaw in winter, opening Drafto at 00:30 local time counts on the previous day.
- **When a day is marked.** Web pings when the signed-in app shell mounts, when the tab becomes visible or gets focus again, and at midnight UTC while the tab is in front, so a tab left open past midnight counts the new day. A tab hidden at midnight counts it when it is shown again. The native apps mark a day whenever the app comes to the front or a sync starts while it is in front, so an app left open in front counts the new day at its next sync. A sync that runs in the background (a reconnect or retry while the app is behind other windows, or the macOS app running with its window closed) marks no day.
- **The client tag is self-reported.** A user can write only their own rows, but could claim any of the five tags, so `by_client` describes usage rather than proving it ([ADR-0023](../adr/0023-per-request-client-tagging.md)).

## Running `pnpm users:stats`

From an interactive session on a machine with `~/drafto-secrets/supabase service keys.txt` (the `PROD:` / `DEV:` lines `pnpm users:delete` also reads):

```bash
pnpm users:stats -- --project prod             # the last 8 ISO weeks, as tables
pnpm users:stats -- --project prod --weeks 12  # 1 to 104 weeks
pnpm users:stats -- --project dev --json       # one JSON object
pnpm users:stats -- --project prod --keys-txt <file>
```

- **Read-only.** It calls each function with `GET /rest/v1/rpc/<name>`, which PostgREST runs in a read-only transaction, and every metric function is `STABLE`, so the database refuses a write even if one were attempted.
- **The key is never printed.** It travels in request headers only; any error text is masked.
- **Interactive sessions only.** It refuses `DRAFTO_UNATTENDED` (factory, support, nightly, the verification lane) and `node --test` before reading any key file, and the verification lane's guard denies any command naming it.
- It prints a retention table after the activation table, and a weekly active users table before the writers table. In `--json` they are `retention` and `activeUsers`.
- `--weeks` sets the weekly tables' range, the retention cohorts included, and the emptied-notes check looks back as far.
- One failing metric doesn't hide the others. The run prints them and exits 1.
- PostgREST caps every response at the project's `max_rows` (1000 by default), stored procedures included, without saying so. Each call asks for the exact count (`Prefer: count=exact`), and a list shorter than its count fails instead of printing part of it. In practice only the emptied notes can grow that long. Rerun with a smaller `--weeks`.
- Exit codes: 0 when every metric was read, 1 on a failure or refusal, 2 on bad arguments.

## The `/admin/stats` page

`apps/web/src/app/(app)/admin/stats/page.tsx`, linked as "Product metrics" from `/admin`, shows every metric to an admin.

- **Access.** It uses `/admin`'s guard, `requireAdmin()` in `apps/web/src/lib/auth/require-admin.ts`. A signed-out visitor goes to `/login` and a signed-in non-admin to `/`. Only after that does the page read the metrics, server-side through the [loader](#web-data-loader-appswebsrclibmetrics), so the service-role key never reaches the browser.
- **Freshness.** The page is `dynamic = "force-dynamic"`, so it is recomputed on every load with no caching. The header shows the generated-at time in UTC and notes that admins and test accounts are excluded.
- **Sections, in order.** Each section is a `Card` with a one-line "what this answers" caption. The captions are the questions in the planning doc's metrics table ("Drafto user usage metrics: what to track", Nov 11, 2026), followed by the definition where it is needed.
  1. **Needs attention:** notes one save emptied in the last 14 days (date, client, characters before, note and user ids), then any platform limit at `warn` / `critical`, then any fresh [app store rating](#app-store-ratings) that dropped 0.2★ or more or got a 1★ or 2★ review, then any store whose ratings are out of date, never read or uncounted. The card is tinted warning. It reads "Nothing needs attention" only when every check ran and found nothing.
  2. **App store ratings:** one row per store (iOS, Android, macOS) with its rating, rating count, change since last week and new reviews, and a link to its source. A stale reading gets a warning "stale" badge, and a store with no reading says so (`store-ratings-section.tsx`, [App store ratings](#app-store-ratings)).
  3. **Platform limits:** a `ProgressBar` per `metrics_platform_limits` row, with used, limit and %. The bar's tone follows the SQL's `level`: `success` below 70%, `warning` from 70%, `danger` from 85%. Below the bars are the [hosting usage](#hosting-usage-egress-vercel) links.
  4. **Activation:** cohorts with signed up, first value and activated, each as "n of m (x%)". A purged `activated` shows as "—*" with a footnote, and an open window as "(open)".
  5. **Writers:** weekly writers with one column per client tag. Weeks whose history is partial are flagged.
  6. **Depth:** medians and maxima per writer, and the four shares as "n of m (x%)".
  7. **Sign-ups:** by week and provider.
  8. **Active users and retention:** weekly active users, with writers as "n of m", per client, then retention per cohort, with week 1 and week 4 as "n of m". If either function is missing (PGRST202), its table reads "Available after usage tracking ships".
- **Layout and data.** The page takes the editor's column of the app shell: `AppShell` hides the editor while a page other than `/` is open (`useRoutePanel()` in `apps/web/src/hooks/use-route-panel.ts`) and keeps it mounted, so an open note is still there after ✕. The page is centred in that column up to its `max-w-4xl`, and below `sm` it is the one panel shown. Picking, searching for or creating a note while it is open goes back to `/`. `/admin` gets the same layout. Tables are newest week first, with numbers right-aligned and units in headers. They scroll sideways inside their card.
- **Personal data.** No email, note text, title or notebook name appears. The integration test checks that the page has no email-shaped text.
- **A failing metric** shows "Couldn't load this metric: …" in its own section, and the rest of the page renders.

## The Monday email

Every Monday at 06:00 UTC, each admin gets a summary of the ISO week that just ended. It runs entirely on Vercel, with no Mac mini job and no new secret.

- **Schedule.** `apps/web/vercel.json` has a `crons` entry, `{ "path": "/api/cron/weekly-metrics", "schedule": "0 6 * * 1" }`, which is 07:00 in Warsaw in winter and 08:00 in summer. On Hobby a cron can run up to 59 minutes late and at most once a day, so a weekly one is allowed.
  - Why not Vercel Schedules, the successor with time zones? It is on Hobby, but it delivers each run to a Vercel Queues topic. That would need a queue consumer, a product Drafto doesn't use, and it doesn't send the `Authorization: Bearer $CRON_SECRET` header the `api/cron/` routes check. Classic `crons` matches `cleanup-trash`. Decided on Nov 22, 2026.
- **The route.** `GET /api/cron/weekly-metrics` (`apps/web/src/app/api/cron/weekly-metrics/route.ts`).
  - It requires `Authorization: Bearer $CRON_SECRET` and answers anything else with 401. It checks the secret in constant time with `hasCronSecret()` (`apps/web/src/lib/cron/has-cron-secret.ts`), the same check `cleanup-trash` uses.
  - `/api/cron` is public at the middleware, as for every cron route, so the secret is the only way in. The route isn't in `PUBLIC_ROUTES`.
  - Without `CRON_SECRET`, every call gets 401. A call from Vercel Cron (user agent `vercel-cron/…`) is also reported to Sentry, since the email then never goes out.
  - It returns only `{ sent, recipients, generatedAt }`, never the metrics.
- **Recipients.** Every account with `profiles.is_admin = true`, looked up at send time by `listAdminEmails()` (`apps/web/src/lib/auth/list-admin-emails.ts`, shared with the new-signup webhook). No address is in the repo or in env vars.
  - With no admins, the route logs it and sends nothing.
  - If the admins can't be listed (the profiles query fails, or not one admin's email can be read), it returns 500.
  - Each admin gets one email, sent to them alone, so no admin sees another's address.
  - An admin whose auth user can't be read is reported to Sentry and left out, and the others still get the email. So a 200 doesn't prove every admin got it: `recipients` counts only the admins found.
- **Sending.** Through Resend with `sendEmail()` (`apps/web/src/lib/email/client.ts`), from `EMAIL_FROM` (`Drafto <hello@drafto.eu>` by default), with reply-to `support@drafto.eu`. A failed send returns 502 with the counts, and is reported to Sentry.
- **What it says.** `buildWeeklyReport()` (`apps/web/src/lib/metrics/weekly-report.ts`) turns the loader's metrics into the report. `weeklyMetricsEmail()` (`apps/web/src/lib/email/weekly-metrics-email.ts`) lays it out as HTML with a text alternative. Nothing is stored between runs: "this week" and "week before" are the two newest complete ISO weeks in each function's own weekly series. In order:
  1. **Subject:** `Drafto weekly metrics — <ISO week>`, with ` — needs attention` appended when the next section isn't clear.
  2. **Needs attention,** on a light warning background:
     - notes one save emptied (date, client, characters before, note id; never the user id), the newest 20 listed and the rest counted with a link to `/admin/stats`. The window starts on the Sunday at 00:00 UTC, 8 days before the run's ISO-week Monday (`weeklyEmptiedSince()`). `metrics_emptied_notes` lists a save only once it is 24 hours old, so a Monday run sees saves up to Sunday 06:00 (later if the cron runs late). Starting each window at the previous Sunday 00:00 leaves no gap between consecutive emails, however late on Monday either runs. A note emptied in the overlap, Sunday 00:00 until the previous run's cutoff, can appear in two emails;
     - then every limit at `warn` (70%) or `critical` (85%), from `metrics_platform_limits()` and the hosted-usage readout alike (Supabase log ingestion included), worst first;
     - then each fresh app store rating that dropped 0.2★ or more or got a 1★ or 2★ review ("iOS rating dropped ▼ 0.3 to 4.2; iOS got a 1★ review");
     - then each store whose ratings are out of date, never read or uncounted ("Android ratings not updated since 2026-12-20 18:20 UTC");
     - then a stale readout and any check that couldn't run, app store ratings included.

     It says "Nothing needs attention" only when every check ran and found nothing, as `deriveNeedsAttention()` decides for the page.

  3. **Headline numbers,** this week beside the week before:
     - weekly active users (`metrics_active_users`; "not tracked yet" where the function is missing);
     - weekly writers from `metrics_writers` (note history), as the page's Writers section shows them. Writers from activity days (`metrics_active_users`) read 0 for every week before activity days were recorded (Nov 2026), so the email doesn't use them;
     - sign-ups;
     - activation for the newest cohort whose 14-day window has closed, beside the cohort before, as counts ("1 of 3 (33.3%)").

     A metric that couldn't load says so on its own line.

  4. **App store ratings:** one row per store: Store, Rating, Ratings, Δ vs last week, New reviews (7 d), with numbers right-aligned. A stale reading is marked "stale" and a store with no reading says "No reading yet". If the ratings couldn't be read, the section says so with the message, and before the job is set up (the function missing) it says it isn't set up yet. See [App store ratings](#app-store-ratings).
  5. **Platform limits:** every resource as a percentage of its limit. That covers each `metrics_platform_limits()` row, and each hosted-usage reading from `metrics_hosted_usage()` as `/admin/stats` shows them: Vercel fast data transfer, CDN requests, function invocations and active CPU, and Supabase egress, cached egress and log ingestion. A stale reading (over 8 days old) is marked.
  6. **Link** to `${APP_URL}/admin/stats`.
- **Format.** Plain HTML in the shared transactional layout (`apps/web/src/lib/email/layout.ts`), at most 560px wide, with short tables and right-aligned numbers. No images, web fonts or tracking pixels. The colours are the design system's light status tokens (`--warning-bg`, `--warning-text`, `--error-text`, `--success-text`) as inline values, kept in step with `globals.css` by hand.
- **Personal data.** The email holds no note text, titles, notebook names, user ids or emails, and the tests check that the body has no email-shaped text. It is still not anonymous: an emptied note appears by its note id, which an admin can look up in the database to reach its owner, so that id is pseudonymous personal data. Because it passes through Resend, the privacy policy's Resend row lists the weekly admin report and says what it holds: totals plus those note ids.
- **Triggering it by hand.** It sends a real email to every admin, on any deployment that has `RESEND_API_KEY` set.

  ```bash
  # With CRON_SECRET from the Vercel project (Production):
  curl -H "Authorization: Bearer $CRON_SECRET" https://drafto.eu/api/cron/weekly-metrics
  # Or, with a Vercel CLI that has `vercel crons` (beta), from apps/web:
  vercel crons run /api/cron/weekly-metrics
  ```

  `vercel crons run` reads the crons of the deployed production project, so it works only after this cron is deployed. Every run emails every admin: after a 502 for one failed send, a re-run sends the others a second copy.

## Web data loader (`apps/web/src/lib/metrics/`)

`loadProductMetrics({ now?, client?, emptiedSince? })` in `load-product-metrics.ts` is the web app's one reader of the metric functions. `/admin/stats` and the [Monday email](#the-monday-email) call it. It is `server-only` and uses the service-role client (`createAdminClient()`), so the caller must already have checked for an admin (or, in the cron, the cron secret). It returns one `ProductMetrics` object (`types.ts`) with `generatedAt`.

- **What it reads.** The weekly windows and the emptied-notes 24-hour cutoff come from the database clock. `now` only sets `generatedAt` and the start of the emptied-notes window. Without `SUPABASE_SERVICE_ROLE_KEY` the loader throws, as `/admin` does, because no metric could load.
  - The weekly metrics cover the last 12 ISO weeks (`METRICS_WEEKS`), sorted newest first.
  - Emptied notes are read from 14 days before `now` (`EMPTIED_NOTES_DAYS`), newest first. The Monday email passes its own `emptiedSince` (see [The Monday email](#the-monday-email)).
  - Calls run in parallel, each with `{ get: true, count: "exact" }`. Like the CLI, that is a read-only `GET /rest/v1/rpc/<name>`, and a list shorter than its count (PostgREST's `max_rows` cap) fails.
- **Each metric is a `MetricResult`**, and is read on its own, so one failure doesn't blank the page:
  - `ok`: the rows parsed.
  - `unavailable`: PostgREST's `PGRST202`, meaning no function on that database matches the name and argument names. It goes to Sentry as a warning, because PostgREST returns the same code when a parameter was renamed.
  - `error`: a database error (such as `42501` [below](#if-sign-ups-and-activation-fail-with-permission-denied)), a thrown call, rows that don't parse, or a list cut short. The cause goes to Sentry with `where: "product-metrics"`, and the message, which never contains a key, is shown in that metric's section.
- **Typed without touching `packages/shared`.** The shared `Database` type doesn't list the metric functions, so one helper (`callRpc`) holds the only cast. Every result goes through the zod row schemas in `rpc-schemas.ts`, which match each function's `returns table (…)`. A value of the wrong type fails the parse rather than showing a wrong number. A key a schema doesn't list is dropped, so a column added later can't put new data, such as an email, on the page by accident.
- **Depth counts are derived.** `metrics_depth` returns shares as percentages rounded to 0.1 points. The loader adds `count = round(pct × writers / 100)` to each one, which is exact below 1,000 writers, so the page can show "3 of 8 (37.5%)". From 1,000 writers on, the share is flagged `approximate` and the page prefixes the count with "≈".
- **`needs-attention.ts`** combines emptied notes with the limits at `warn` / `critical`, worst first, the fresh app store ratings with a drop or a low-star review, and the stores whose ratings are out of date, never read or uncounted. If any of those metrics couldn't be read, it says "nothing needs attention" for none. Ratings that are `unavailable` (the function missing) aren't flagged, as for the hosting usage.
- **`format.ts`** holds the formatting, which shows every rate with its counts ("1 of 8 (12.5%)", "0 of 0"), binary MB / GB, and "—" for null. The client column order comes from `DRAFTO_CLIENT_TAGS`, plus `untagged` for writers, the same order as the CLI's.

### Hosting usage (egress, Vercel)

The database can't measure egress or Vercel usage, so the step 3 spec asked whether the providers' APIs return them on the plans in use with a read-only token. The answer, checked against both providers' API docs on Nov 21, 2026:

- **Supabase (Free).**
  - The Management API has read-only **scoped personal access tokens**, GA since Oct 2026, with a Usage Analytics (Read) permission.
  - Its usage endpoints (`GET /v1/projects/{ref}/analytics/endpoints/usage.api-counts`, `usage.api-requests-count`, `functions.combined-stats`) return only request counts and edge-function stats.
  - No endpoint returns egress (database, storage or cached). The org Usage page in the dashboard is the only place to see it.
- **Vercel (Hobby).**
  - `GET /v1/billing/charges` (FOCUS-format JSONL, since Feb 2026) returns usage per service, such as fast data transfer, function invocations, active CPU and edge requests. The docs don't say whether it works on Hobby.
  - Tested on Nov 21, 2026: `vercel usage --format json` (CLI 56.5, which reads the same billing data) answered `Costs not found (404)` for the Hobby team. So on Hobby there are no usage figures to fetch, whatever token is used. They appear only after moving to Pro, a new monthly cost.
  - No Vercel access token is read-only. Every scope (full account, team, project) can write within it, and the billing endpoint needs at least a team-scoped token.

Neither provider has both the data and a read-only credential, and a full-access token in Vercel's environment just to draw a bar would be a worse trade. Both dashboards do show the figures, so they are read from there once a week ([ADR-0093](../adr/0093-weekly-hosting-usage-readout.md)):

- **The readout.** On Sunday at 20:00 the Mac mini's browser runner opens the two usage pages read-only and posts the figures as shown. Its guard allows only those two URLs, with no clicks or typing. It ships in its own PR (the `usage` kind of the factory's browser runner, documented in the runbook's "Browser runner"). Until it runs, the page says no readout has come in yet.
- **The route.** `POST /api/cron/hosted-usage` takes the readout with `Authorization: Bearer $HOSTED_USAGE_SECRET`, a secret that can do nothing else. It validates the body (`hosted-usage-readout.ts`: known resources, each once, plausible amounts, no extra fields) and inserts one row per reading into `hosted_usage_snapshots` as the service role.
- **The metric.** `metrics_hosted_usage()` returns the newest reading per resource against its plan limit:

  | Resource                      | Unit      | Limit     |
  | ----------------------------- | --------- | --------- |
  | `vercel_fast_data_transfer`   | GB        | 100       |
  | `vercel_cdn_requests`         | count     | 1,000,000 |
  | `vercel_function_invocations` | count     | 1,000,000 |
  | `vercel_active_cpu`           | CPU-hours | 4         |
  | `supabase_egress`             | GB        | 5         |
  | `supabase_cached_egress`      | GB        | 5         |
  | `supabase_log_ingestion`      | GB        | 1         |

  Log ingestion is the log data Supabase ingests across all of the org's projects (Postgres, API gateway, Auth, Storage, Realtime and the rest) in the billing cycle. The Free plan includes 1 GB. Supabase says billing for it starts after a grace period that ends in early 2027. It was added in `20261122000001_hosted_usage_log_ingestion.sql`, when it stood at 1.02 GB (102%), so `/admin/stats` and the Monday email (#823) flag it before it can cost anything.

  Readings and limits are kept in the dashboard's unit, so the percentage doesn't depend on decimal vs binary gigabytes. Levels are as in `metrics_platform_limits()`: `ok` below 70%, `warn` from 70%, `critical` from 85%. A reading more than 8 days old is `stale`. Readings are only added: a resource that drops out of the dashboard keeps its last row and goes stale.

- **The page.**
  - Platform limits shows the readings as bars, each with when it was read and the dashboard's usage period. A stale one carries a "stale" badge. With no readings yet, it says the Mac mini reads them on Sunday evening.
  - The links to both usage pages stay, as the source and the fallback.
  - Needs attention flags a reading at `warn` or `critical`, and a readout that hasn't run: every reading stale, shown with when the newest was read. One stale resource among fresh ones only gets its badge. A readout that was never set up (the function missing) isn't flagged.
- **Keeping the limits current.** Plan limits change. Update the constants in `metrics_hosted_usage()` in a new migration, as for `metrics_platform_limits()`.

## App store ratings

How each store rates Drafto, read once a week on the Mac mini and shown in the [Monday email](#the-monday-email) and on [`/admin/stats`](#the-adminstats-page) ([#984](https://github.com/JakubAnderwald/drafto/issues/984), [ADR-0118](../adr/0118-weekly-app-store-ratings-readout.md)). Like the [hosting usage](#hosting-usage-egress-vercel), the database can't measure it, so a job reads it from outside and posts it.

### What each row shows

One row per store, always in the order iOS, Android, macOS:

| Column            | Shows                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Store             | iOS, Android or macOS, with a link to its source (the App Store listing, the Mac App Store listing, or the Google Play listing) |
| Rating            | The newest average, to one decimal ("4.6"). "No ratings yet" when the store has none.                                           |
| Ratings           | How many ratings there are, 0 included. "—" when they can't be counted.                                                         |
| Δ vs last week    | The change from the previous week's reading: "▲ 0.1", "▼ 0.2", "0.0", or "—" with no previous reading                           |
| New reviews (7 d) | Written reviews in the 7 × 24 hours before the reading: "0", or "3 (lowest 2★)"                                                 |

A store with no reading at all reads "No reading yet". A stale reading carries a "stale" badge on the page and "stale" in the email.

### Definitions

`metrics_store_ratings()` returns each store's newest reading (newest `captured_at`, ties broken by `id`) with:

- **The previous week's reading:** the store's newest reading from 6 to 14 days before the newest one, both ends included. A rerun in the same week, under 6 days before the newest, is ignored. With none in the window, the previous values and the change are null.
- **A drop** (`rating_dropped`): the average fell by 0.2★ or more since the previous week's reading, on the unrounded averages. So 4.64 → 4.44 is a drop even though both show as 4.6 and 4.4, and 4.55 → 4.36 isn't.
- **A low-star review** (`low_star_review`): the lowest new written review is 1★ or 2★.
- **Stale** (`stale`): the reading is more than 7 days 6 hours old, so one missed Sunday run shows in the next morning's email ([ADR-0133](../adr/0133-flag-store-ratings-that-could-not-be-read.md)). In a normal week a reading gets at most about 7 days 1.5 hours old. After a missed run it is at least 7 days 11 hours old when the email goes out.
- **Needs attention** lists, per store:
  - a fresh reading with a drop or a low-star review. A stale reading's drop isn't news, so it isn't listed;
  - a stale reading: "Android ratings not updated since 2026-12-20 18:20 UTC";
  - a store with no reading while another store has one: "Android ratings have never been read". With no reading for any store, the job was never set up, and nothing is flagged;
  - a fresh reading with no count ("—"): "Android rating count couldn't be read".
- **New reviews:** written reviews whose date falls in the 7 × 24 hours before the job's run.

### Sources

| Figure            | iOS                                                                                                                                       | macOS                                     | Android                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Average and count | The public iTunes lookup (`entity=software`) in every storefront, combined as a count-weighted mean, with the counts summed               | The same lookup with `entity=macSoftware` | Average: the "Total Average Rating" of the Play Console's monthly ratings overview export, in the account's Cloud Storage bucket, read with a `devstorage.read_only` token from the existing Play service account. Count: the rated rows across the reviews exports, each review link counted once: 0 with no average either, or null ("—") when there is an average or a new review but no rated row |
| New reviews       | The App Store Connect API: `customerReviews` of the app's `IOS` App Store versions, asking for the `rating` and `createdDate` fields only | The same, for the `MAC_OS` versions       | The Android Publisher API's `reviews.list` (`GET` only), which returns the last week's written reviews                                                                                                                                                                                                                                                                                                |

### How it flows

1. **The job.** `node scripts/store-ratings.mjs` on the Mac mini, weekly on Sunday at 19:00. `scripts/lib/store-ratings/apple.mjs` reads Apple's figures (the storefront list is in `storefronts.mjs`) and `google.mjs` Play's. Every request to App Store Connect, the Android Publisher API and Cloud Storage is a `GET`. It keeps the aggregates only, and drops review text and names as each response is read.
2. **The route.** `POST /api/cron/store-ratings` takes `{ "readings": [ … ] }` with `Authorization: Bearer $STORE_RATINGS_SECRET`, a secret that can do nothing else, checked in constant time by `hasBearerSecret()` (`apps/web/src/lib/cron/has-bearer-secret.ts`, shared with the hosted-usage route and `hasCronSecret()`). The body is strict (`store-ratings-readout.ts`): one to three readings, each store at most once, an average from 1 to 5 or null, whole counts, a lowest star from 1 to 5 exactly when there are new reviews, and no other keys. It answers 201 `{ inserted }`, 400 `Invalid readout: …`, 401 on a wrong secret, and 500 when the secret isn't set or the insert fails.
3. **The table.** `store_rating_snapshots` gets one row per reading. RLS is on with no policies, and only `service_role` may select or insert. Rows are only added.
4. **The page and the email.** `loadProductMetrics()` reads `metrics_store_ratings()` once, as `storeRatings`. `store-ratings.ts` turns the rows into the three views both of them show.

### Caveats

- **Apple's figures are per storefront.** The lookup answers one storefront at a time, so the job makes about 175 lookups at up to 20 a minute, about 20 minutes a run, and reports their count-weighted mean. The lookup lags the store by about a day.
- **iOS and Mac share an app record** (6760675784). The Mac lookup can answer with that record's `kind: "software"` result rather than a `mac-software` one. The job takes it for macOS when its `supportedDevices` names a Mac, and prefers a `mac-software` result when there is one. If Apple pools their ratings under the record, the two rows match.
- **The Android count is only as complete as the reviews exports.** It counts the rated rows of every monthly reviews export it finds, each review link once. If a month's export is missing, or the exports leave out star-only ratings (ratings without a review), the count is low.
- **No reviews export means 0 Android ratings, unless Play reports an average or a new review.** Google writes no reviews export for an app without reviews. With an average, or a new review from the live API, but no rated row in any export, there are ratings the job can't count, so the count is null, shows as "—" and is listed under Needs attention. If the first ratings are star-only and the exports leave those out, that line repeats every week until someone writes a review. A bucket the job can't list fails the Android reading instead, so it never shows as 0.
- **The Android link follows `GOOGLE_PLAY_PUBLIC`** in `apps/web/src/lib/store-links.ts`: the Google Play listing while it is `true`, as now, and the Play Console if the app is ever taken off Play. The row reads "No ratings yet" until Play reports an average.
- **Play reports an edited review as new**, so an old review edited in the week counts again, with its new star.
- **The 7-day window is the run's.** A run that is late, or a missed week, can leave a review near the window's edge out, or count it in two weeks.
- **A failed or missed run shows in two places.** A failed run emails the operator. A run that never started (the Mac mini was off) can't. Either way the last rows go stale, and Needs attention lists each such store in the next Monday email.
- **A rerun hides the next missed run for a week.** After a run by hand in midweek, the reading is under 7 days old on the Monday after a missed Sunday, so it isn't stale yet.

### One-time setup (Mac mini)

1. Make the route's secret, store it once on each side, and never print it:

   ```bash
   umask 077 && printf 'STORE_RATINGS_SECRET=%s\n' "$(openssl rand -hex 32)" > ~/drafto-secrets/store-ratings.env
   chmod 600 ~/drafto-secrets/store-ratings.env
   ```

   Add the same value to the Vercel project as `STORE_RATINGS_SECRET` (at least 32 characters), in the **Production** environment, and redeploy. The route answers 500 until it has it.

2. Add the other keys to `~/drafto-secrets/store-ratings.env`, one `KEY=VALUE` per line. The job refuses the file if it is readable by anyone but you.

   | Key                         | Value                                                                                                                                                             |
   | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `STORE_RATINGS_SECRET`      | From step 1. Required unless `--dry-run`.                                                                                                                         |
   | `STORE_RATINGS_URL`         | Optional. Default `https://drafto.eu/api/cron/store-ratings`.                                                                                                     |
   | `ASC_KEY_ID`                | The existing App Store Connect API key's ID, the one the release lanes use (`ASC_API_KEY_ID` in `~/drafto-secrets/android-env.sh`).                               |
   | `ASC_ISSUER_ID`             | Its issuer ID (`ASC_API_ISSUER_ID` there).                                                                                                                        |
   | `ASC_KEY_PATH`              | The path to its `.p8` in `~/drafto-secrets/` (`ASC_API_KEY_P8_PATH` there).                                                                                       |
   | `APPLE_APP_ID`              | Optional. Default `6760675784`.                                                                                                                                   |
   | `PLAY_SERVICE_ACCOUNT_JSON` | The path to the existing Play service-account JSON the release lanes use (`apps/mobile/google-play-service-account.json` in the primary checkout).                |
   | `PLAY_PACKAGE`              | Optional. Default `eu.drafto.mobile`.                                                                                                                             |
   | `PLAY_EXPORT_BUCKET`        | The Play Console's reports bucket, `pubsite_prod_rev_<number>`: Play Console → Download reports → Reviews → Copy Cloud Storage URI, without `gs://` and the path. |

3. In the Play Console, Users and permissions, give the service account **View app information and download bulk reports** (account-wide, or for the Drafto app). Without it, the export reads fail with 403.
4. Run it once without posting, and check the three questions it answers:

   ```bash
   cd /Users/jakub/code/drafto && node scripts/store-ratings.mjs --dry-run
   ```

   - Does each store have a reading, and does it match what App Store Connect and the Play Console show?
   - Do the iOS and macOS rows match each other exactly? If so, Apple pools them (see Caveats).
   - Does the Android count match the total number of ratings the Play Console shows? A lower count means a monthly reviews export is missing from the bucket, since the job counts only the exports it finds, or the exports leave out star-only ratings (see Caveats). Check first that the bucket has a reviews export for every month since the first rating. A null count means Play reports an average or a new review but no export has a rated row.

5. Load the launchd agent `~/Library/LaunchAgents/eu.drafto.store-ratings.plist`, weekly on Sunday at 19:00 local time:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key>
     <string>eu.drafto.store-ratings</string>
     <key>ProgramArguments</key>
     <array>
       <string>/opt/homebrew/bin/node</string>
       <string>/Users/jakub/code/drafto/scripts/store-ratings.mjs</string>
     </array>
     <key>WorkingDirectory</key>
     <string>/Users/jakub/code/drafto</string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>PATH</key>
       <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
     </dict>
     <key>StartCalendarInterval</key>
     <dict>
       <key>Weekday</key>
       <integer>0</integer>
       <key>Hour</key>
       <integer>19</integer>
       <key>Minute</key>
       <integer>0</integer>
     </dict>
     <key>StandardOutPath</key>
     <string>/Users/jakub/code/drafto/logs/launchd-store-ratings-stdout.log</string>
     <key>StandardErrorPath</key>
     <string>/Users/jakub/code/drafto/logs/launchd-store-ratings-stderr.log</string>
   </dict>
   </plist>
   ```

   ```bash
   launchctl load -w ~/Library/LaunchAgents/eu.drafto.store-ratings.plist
   launchctl kickstart -k "gui/$(id -u)/eu.drafto.store-ratings"   # one real run now
   ```

   The plist holds no secret: the job reads `~/drafto-secrets/store-ratings.env` itself. It runs from the primary checkout, so it picks up a change to the job on the next `git pull`. After the first real run, `/admin/stats` shows the three rows.

### Triage

Each store is read on its own, so one that fails doesn't stop the others from posting. A run where any store couldn't be read, or the post failed, emails the operator once through the factory's zoho-cli mail path (`sendEmail` in `scripts/lib/toolchain-health.mjs`) and exits 1. The subject is "Drafto: weekly store-ratings readout failed", or "… incomplete" when some stores were posted, and the body lists each failed source with its reason. A store that isn't posted keeps its last row, which goes stale after 7 days 6 hours and is then listed under Needs attention. `--dry-run` never emails.

- **The env file is refused:** `chmod 600 ~/drafto-secrets/store-ratings.env`.
- **401 or 403 from App Store Connect:** the key was revoked or its ID, issuer or `.p8` path is wrong. Check against `android-env.sh`.
- **403 from Cloud Storage:** the service account lacks "View app information and download bulk reports", or `PLAY_EXPORT_BUCKET` is wrong.
- **The post fails with HTTP 401:** the two copies of `STORE_RATINGS_SECRET` differ. **HTTP 500:** Vercel doesn't have it yet, or the insert failed (Sentry has the cause). **HTTP 400:** the job sent a reading the route's schema rejects; the message names the field.
- **A wrong-looking figure:** run `node scripts/store-ratings.mjs --dry-run` and compare it with the consoles.

### Privacy

Only store-level aggregates are stored: per store and run, the average, the rating count, how many new reviews and the lowest star among them. The job drops review text and reviewer names as it reads each response, and never stores, logs or posts them. The figures describe the app, not Drafto's users, and come from Apple and Google, whose consoles already hold them, so the privacy policy doesn't change.

## If sign-ups and activation fail with permission denied

`metrics_signups` and `metrics_activation` read `auth.users` as `service_role` (`metrics_activation` and `metrics_retention` through `metrics_cohort_activation`), so the migration grants it `select (id, created_at, raw_app_meta_data)` on that table. Where the migration's role can't make that grant, the migration doesn't fail. It warns `product metrics: service_role cannot read auth.users …` and points here. Those functions then fail with `permission denied` (`42501`), in `pnpm users:stats` and in `pnpm test:live:supabase -- --only metrics`. The other metrics still work.

Check in the project's SQL editor. All four values must be `true`:

```sql
select
  has_schema_privilege('service_role', 'auth', 'usage') as auth_usage,
  has_column_privilege('service_role', 'auth.users', 'id', 'select') as id,
  has_column_privilege('service_role', 'auth.users', 'created_at', 'select') as created_at,
  has_column_privilege('service_role', 'auth.users', 'raw_app_meta_data', 'select') as raw_app_meta_data;
```

To restore access, grant the same three columns, and no others, as a role that holds the grant option on `auth.users`. On prod, run it only after an explicit yes:

```sql
grant usage on schema auth to service_role;
grant select (id, created_at, raw_app_meta_data) on auth.users to service_role;
```

Don't grant `select` on the whole table: the functions read nothing else, and the [invariants](#modifying-safely) keep it that way. Then run the check again, and on dev also the live test. If no role you can use holds the grant option, a grant made by hand can't fix it. Reading `auth.users` another way, for example through a `SECURITY DEFINER` wrapper, is a design change: it needs a new migration and an ADR that supersedes [0075](../adr/0075-product-metrics-as-service-role-sql-functions.md).

## Code paths

| Concern                                                                                                                                                 | Path                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `note_text_chars`                                                                                                                                       | `supabase/migrations/20261112000001_note_text_chars.sql`                                                                                                                     |
| Exclusion table, helpers, the six metrics, permissions                                                                                                  | `supabase/migrations/20261112000002_product_metrics.sql`                                                                                                                     |
| `usage_daily`, `record_activity`, the rollup, `metrics_cohort_activation`, `metrics_activation` re-created, `metrics_active_users`, `metrics_retention` | `supabase/migrations/20261113000003_usage_daily.sql`                                                                                                                         |
| The rollup's pg_cron schedule                                                                                                                           | `supabase/migrations/20261113000004_usage_daily_cron.sql`                                                                                                                    |
| Client tags, day queue helpers, `recordActivity`                                                                                                        | `packages/shared/src/constants.ts`, `packages/shared/src/activity/{activity-days,record-activity}.ts`                                                                        |
| Web ping                                                                                                                                                | `apps/web/src/hooks/use-activity-ping.ts`, `apps/web/src/components/layout/activity-ping.tsx`, `apps/web/src/app/(app)/layout.tsx`                                           |
| MCP ping                                                                                                                                                | `apps/web/src/lib/api/record-mcp-activity.ts`, `apps/web/src/app/api/mcp/route.ts`                                                                                           |
| Native ping (mirrored)                                                                                                                                  | `apps/{mobile,desktop}/src/db/activity-days.ts`, `apps/{mobile,desktop}/src/db/sync.ts`, the tag in `apps/{mobile,desktop}/src/lib/supabase.ts`                              |
| `/admin/stats` page and its sections                                                                                                                    | `apps/web/src/app/(app)/admin/stats/`                                                                                                                                        |
| Admin guard shared by `/admin` and `/admin/stats`                                                                                                       | `apps/web/src/lib/auth/require-admin.ts`                                                                                                                                     |
| Unit: the page guard and the sections' empty, unavailable and error states                                                                              | `apps/web/__tests__/unit/{admin-stats-page-auth,admin-stats-sections}.test.ts{,x}`                                                                                           |
| Integration: the page against faked metric functions                                                                                                    | `apps/web/__tests__/integration/admin-stats-page.test.tsx`                                                                                                                   |
| E2E: an admin sees every section (`chromium-admin`, `main` only); signed-out and non-admin redirects                                                    | `apps/web/e2e/admin.spec.ts`, `apps/web/e2e/security.spec.ts`                                                                                                                |
| E2E: the page fills the editor's column at three widths, and an open note survives a visit (`chromium-admin`, `main` only)                              | `apps/web/e2e/admin.spec.ts`                                                                                                                                                 |
| Unit + integration: the route panel takes the editor's column, and opening a note goes back to `/`                                                      | `apps/web/__tests__/unit/use-route-panel.test.ts`, `apps/web/__tests__/integration/app-shell.test.tsx`                                                                       |
| Web data loader: `loadProductMetrics`, row schemas, `MetricResult`, needs attention, formatting, hosting-usage links                                    | `apps/web/src/lib/metrics/{load-product-metrics,rpc-schemas,types,needs-attention,format,hosted-usage}.ts`                                                                   |
| Unit: the web loader, formatting and needs attention, with a faked client                                                                               | `apps/web/__tests__/unit/{load-product-metrics,metrics-format,metrics-needs-attention}.test.ts`                                                                              |
| Hosting usage: table, `metrics_hosted_usage()`, permissions (ADR-0093)                                                                                  | `supabase/migrations/20261121000002_hosted_usage_snapshots.sql`                                                                                                              |
| Hosting usage: the ingest route and its body schema                                                                                                     | `apps/web/src/app/api/cron/hosted-usage/route.ts`, `apps/web/src/lib/metrics/hosted-usage-readout.ts`                                                                        |
| Hosting usage: the readings on the page                                                                                                                 | `apps/web/src/app/(app)/admin/stats/hosted-usage-list.tsx`                                                                                                                   |
| Unit: the route, the readout schema                                                                                                                     | `apps/web/__tests__/unit/{hosted-usage-route,hosted-usage-readout}.test.ts`                                                                                                  |
| App store ratings: table, `metrics_store_ratings()`, permissions (ADR-0118)                                                                             | `supabase/migrations/20261210000001_store_rating_snapshots.sql`, `20261228000001_store_ratings_stale_after_missed_run.sql` (the stale limit, ADR-0133)                       |
| App store ratings: the ingest route, its body schema and the shared bearer-secret check                                                                 | `apps/web/src/app/api/cron/store-ratings/route.ts`, `apps/web/src/lib/metrics/store-ratings-readout.ts`, `apps/web/src/lib/cron/has-bearer-secret.ts`                        |
| App store ratings: the views and attention lines, the page section                                                                                      | `apps/web/src/lib/metrics/store-ratings.ts`, `apps/web/src/app/(app)/admin/stats/store-ratings-section.tsx`                                                                  |
| App store ratings: the Mac mini job (CLI, Apple and Play readers, storefront list)                                                                      | `scripts/store-ratings.mjs`, `scripts/lib/store-ratings/{apple,google,storefronts}.mjs`                                                                                      |
| App store ratings: the Mac mini job's tests (faked fetch, no network)                                                                                   | `scripts/__tests__/store-ratings.test.mjs`                                                                                                                                   |
| Unit: the route, the readout schema, the views, the bearer check; integration: the route                                                                | `apps/web/__tests__/unit/{store-ratings-route,store-ratings-readout,store-ratings,has-bearer-secret}.test.ts`, `apps/web/__tests__/integration/store-ratings-route.test.ts`  |
| Monday email: the cron route, cron-secret check, admin recipients                                                                                       | `apps/web/src/app/api/cron/weekly-metrics/route.ts`, `apps/web/src/lib/cron/has-cron-secret.ts`, `apps/web/src/lib/auth/list-admin-emails.ts`                                |
| Monday email: the report and its HTML / text layout                                                                                                     | `apps/web/src/lib/metrics/weekly-report.ts`, `apps/web/src/lib/email/{weekly-metrics-email,layout}.ts`                                                                       |
| Unit: the route, report, layout, recipients; integration: the route against faked Supabase and Resend                                                   | `apps/web/__tests__/unit/{weekly-metrics-route,weekly-report,weekly-metrics-email,list-admin-emails}.test.ts`, `apps/web/__tests__/integration/weekly-metrics-route.test.ts` |
| CLI (`pnpm users:stats`)                                                                                                                                | `scripts/user-stats.mjs`                                                                                                                                                     |
| Service-role key reader shared with `users:delete`                                                                                                      | `scripts/lib/service-keys-txt.mjs`                                                                                                                                           |
| Operator-only guard for the verification lane                                                                                                           | `scripts/lib/verify-guard.mjs`                                                                                                                                               |
| Unit: `note_text_chars` in PGlite                                                                                                                       | `scripts/__tests__/note-text-chars.test.mjs`                                                                                                                                 |
| Unit: every metric in PGlite, with backdated data                                                                                                       | `scripts/__tests__/product-metrics.test.mjs`                                                                                                                                 |
| Unit: `usage_daily`, `record_activity`, the rollup and the two new metrics in PGlite                                                                    | `scripts/__tests__/usage-daily.test.mjs`                                                                                                                                     |
| Unit: the CLI, with a faked fetch                                                                                                                       | `scripts/__tests__/user-stats.test.mjs`                                                                                                                                      |
| Unit: shared day logic, and the tag list against the check constraint                                                                                   | `packages/shared/__tests__/{activity-days,record-activity,client-tags-drift}.test.ts`                                                                                        |
| Unit: web and MCP pings                                                                                                                                 | `apps/web/__tests__/unit/{use-activity-ping,record-mcp-activity,mcp-route}.test.ts`                                                                                          |
| Integration: `<ActivityPing />` under StrictMode                                                                                                        | `apps/web/__tests__/integration/activity-ping.test.tsx`                                                                                                                      |
| Unit: native queue and sync wiring                                                                                                                      | `apps/{mobile,desktop}/__tests__/db/{activity-days,sync}.test.ts`                                                                                                            |
| E2E: opening the web app records today's `web` row                                                                                                      | `apps/web/e2e/usage-daily.spec.ts`                                                                                                                                           |
| Dev live test (`--only metrics`)                                                                                                                        | `scripts/__tests__/product-metrics.live.test.mjs`                                                                                                                            |
| Dev live test (`--only usage-daily`): `record_activity`'s limits and RLS                                                                                | `scripts/__tests__/usage-daily.live.test.mjs`                                                                                                                                |

## Related ADRs

- [0075 — Product Metrics as Service-Role SQL Functions](../adr/0075-product-metrics-as-service-role-sql-functions.md)
- [0088 — Activity Days Instead of Event Analytics](../adr/0088-activity-days-instead-of-event-analytics.md)
- [0022 — Note Content History](../adr/0022-note-content-history.md) (the source of writes, and its 30-day retention)
- [0023 — Per-Request Client Tagging](../adr/0023-per-request-client-tagging.md) (the `archived_by` client tags)
- [0052 — Explicit Data API Grants](../adr/0052-explicit-data-api-grants.md)
- [0093 — Weekly Hosting-Usage Readout from the Vercel and Supabase Dashboards](../adr/0093-weekly-hosting-usage-readout.md)
- [0118 — Weekly App Store Ratings Readout from the Store APIs on the Mac Mini](../adr/0118-weekly-app-store-ratings-readout.md)
- [0133 — Flag Store Ratings That Could Not Be Read](../adr/0133-flag-store-ratings-that-could-not-be-read.md)

## Cross-platform notes

The metrics read the server tables every platform writes to. They see a native client's write once sync pushes it: an overwrite is tagged `mobile-ios`, `mobile-android` or `desktop-macos`, and a note created offline arrives as an insert, counted as `untagged`.

Activity days come from every platform: web from the app shell, iOS, Android and macOS from the sync code, and MCP from the route ([Who writes it](#who-writes-it)). The native ping lives in `apps/mobile/src/db/` and `apps/desktop/src/db/`, which must stay in step like the rest of the sync code.

## Modifying safely

- Invariants:
  - Every metric function and helper is `SECURITY INVOKER`, `set search_path = public, pg_catalog`, `STABLE` (`note_text_chars` is `IMMUTABLE`), and revokes `execute` from `public`, `anon` and `authenticated`, granting it to `service_role` only. A new one does the same, in the migration that creates it. `scripts/__tests__/product-metrics.test.mjs` fails on any public function it doesn't list.
  - The two activity-day writers are the exceptions, and stay `SECURITY DEFINER` with the same pinned `search_path`: `record_activity`, executable by `authenticated` only, writes rows for `auth.uid()` and nobody else; `rollup_usage_daily`, executable by `service_role` only, sets counts and never adds to them, so a rerun is safe.
  - `usage_daily` stays out of reach of `anon` and `authenticated`: no policies and no grants. Signed-in clients write it only through `record_activity`.
  - `usage_daily` records days only. A note id, title, screen, action or duration would be a privacy-policy change and needs a new ADR.
  - Every per-user metric excludes through `metrics_excluded_user_ids()`. Don't re-state the rule.
  - The metric functions read `auth.users` through three columns only (`id`, `created_at`, `raw_app_meta_data`), the ones the migration grants to `service_role`. Reading another column (`email`) fails with permission denied where `service_role` has no table-wide grant. When the migration couldn't grant these columns, see [If sign-ups and activation fail with permission denied](#if-sign-ups-and-activation-fail-with-permission-denied).
  - No function returns note text, titles or notebook names.
- Files that must change together:
  - A new editor content shape → `note_text_chars` (a new migration) and its PGlite test, alongside `extract_text_from_jsonb` and `packages/shared/src/editor/extract-text.ts`.
  - A new client tag (ADR-0023) → `ACTIVE_CLIENT_COLUMNS` in `scripts/user-stats.mjs`, which the writers table's `CLIENT_COLUMNS` extends with `untagged` (unknown tags still print, after the known ones). The web loader's `format.ts` takes its columns from `DRAFTO_CLIENT_TAGS` (the script can't import it), so it follows without an edit. If it should count as an activity day too: `DRAFTO_CLIENT_TAGS`, then a new migration for the `usage_daily_client_check` constraint, `record_activity`'s tag check and the rollup's tag order, and the privacy policy's list of device kinds.
  - What `usage_daily` records, or its 13-month retention → `apps/web/src/app/privacy/policy-{en,pl}.tsx` and `apps/web/__tests__/integration/legal-pages.test.tsx` ([privacy policy](./privacy-policy.md)), and ADR-0088.
  - A changed definition → the function (in a new migration), this doc's table, the PGlite test and the live test.
  - A new store, or a changed rating definition (previous week's window, drop threshold, low-star cut-off, staleness) → the table's check constraint and `metrics_store_ratings()` (a new migration), `STORE_RATING_STORES` in `store-ratings-readout.ts`, `store-ratings.ts` and `store-ratings-section.tsx`, the job in `scripts/store-ratings.mjs` and `scripts/lib/store-ratings/`, this doc's [App store ratings](#app-store-ratings) and ADR-0118.
  - A new hosting-usage resource → the table's check constraint and the limits in `metrics_hosted_usage()` (a new migration), `HOSTED_USAGE_RESOURCES` in `hosted-usage-readout.ts`, and the readout's parser and prompt (ADR-0093).
  - A changed return column (a new migration) → the function's row schema in `apps/web/src/lib/metrics/rpc-schemas.ts`, the section that shows it under `apps/web/src/app/(app)/admin/stats/`, and `scripts/user-stats.mjs`. Until the schema matches, the page shows that metric as an error.
- A new or changed function reaches dev only once the migration is pushed there, so run the live test after `pnpm supabase:push`.

## Verify

```bash
(cd scripts && node --test __tests__/note-text-chars.test.mjs __tests__/product-metrics.test.mjs __tests__/store-ratings.test.mjs __tests__/usage-daily.test.mjs __tests__/user-stats.test.mjs)
pnpm --filter=@drafto/shared test
(cd apps/web && pnpm exec vitest run __tests__/unit/store-ratings-route.test.ts __tests__/unit/store-ratings-readout.test.ts __tests__/unit/store-ratings.test.ts __tests__/unit/has-bearer-secret.test.ts __tests__/integration/store-ratings-route.test.ts)
pnpm migration:check

# Operator, interactive session, after the migrations reach dev:
pnpm test:live:supabase -- --only metrics
pnpm test:live:supabase -- --only usage-daily
pnpm users:stats -- --project dev
node scripts/store-ratings.mjs --dry-run   # Mac mini, after the one-time setup
```
