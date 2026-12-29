-- App store ratings for the Monday metrics email and /admin/stats (ADR 0118):
-- each store's average rating, its rating count and the written reviews
-- created in the 7 x 24 h before the reading, read once a week by the Mac
-- mini's store-ratings job (scripts/store-ratings.mjs) and posted to
-- /api/cron/store-ratings, which inserts them here as the service role. The
-- App Store and Mac App Store averages and counts come from the public iTunes
-- lookup and their reviews from the App Store Connect API; Google Play's
-- average comes from the Play Console's ratings overview export, its count
-- from the Play review exports, and its reviews from the Play reviews API
-- (reviews.list).
--
-- Why a weekly job: Apple's and Google's APIs need credentials that only the
-- Mac mini holds (the App Store Connect key and the Play service account the
-- release lanes use), and a rating moves slowly enough that a weekly reading
-- is what the Monday email needs. The job mirrors the hosted-usage readout
-- (ADR 0093, 20261121000002_hosted_usage_snapshots.sql).
--
-- Ground rules:
--   - Store-level aggregates only: no review text, no reviewer, no user data.
--     A reading keeps only how many reviews arrived and the lowest star among
--     them.
--   - A store with no ratings yet stores a null average and, when the store
--     doesn't say, a null count; they are never stored as 0.
--   - The week-on-week change pairs the newest reading with the previous
--     week's (6 to 14 days older), so a rerun in the same week doesn't hide a
--     drop. The flags (a drop of 0.2 or more, a review of 1 or 2 stars) use
--     the unrounded averages; how they are shown is the app's job.
--   - service_role only (ADR 0075): RLS on with no policies, and no grants to
--     anon or authenticated.

-- =============================================================================
-- TABLE
-- =============================================================================

create table public.store_rating_snapshots (
  id uuid primary key default gen_random_uuid(),
  -- When the job read the stores (the route's insert time).
  captured_at timestamptz not null default now(),
  -- The store the reading is from; macos is the Mac App Store.
  store text not null check (store in ('ios', 'android', 'macos')),
  -- The store's average star rating; null while the app has no ratings there.
  average_rating numeric check (average_rating between 1 and 5),
  -- How many ratings the average is over; null when the store doesn't say.
  rating_count integer check (rating_count >= 0),
  -- Written reviews created in the 7 x 24 h before the reading.
  new_review_count integer not null default 0 check (new_review_count >= 0),
  -- The lowest star among those reviews: set exactly when there are some.
  lowest_new_review_star smallint check (lowest_new_review_star between 1 and 5),
  check ((new_review_count = 0) = (lowest_new_review_star is null))
);

comment on table public.store_rating_snapshots is
  'Weekly App Store, Mac App Store and Google Play rating readings (ADR 0118); '
  'service_role only.';

create index store_rating_snapshots_store_captured_idx
  on public.store_rating_snapshots (store, captured_at desc);

alter table public.store_rating_snapshots enable row level security;

revoke all on table public.store_rating_snapshots from public, anon, authenticated;
grant select, insert on table public.store_rating_snapshots to service_role;

-- =============================================================================
-- METRIC
-- =============================================================================

-- The newest reading of each store with the previous week's: the store's
-- newest reading captured 6 to 14 days (inclusive) before it, so another
-- reading less than 6 days older (a rerun in the same week) is ignored. The
-- changes are unrounded and null when either side is null. stale marks a
-- newest reading more than 8 days old (the job runs weekly); the flags don't
-- look at it, and Needs attention leaves stale rows out. A store never read
-- has no row. Order: ios, android, macos.
create or replace function public.metrics_store_ratings()
returns table (
  store text,
  average_rating numeric,
  rating_count integer,
  new_review_count integer,
  lowest_new_review_star integer,
  captured_at timestamptz,
  previous_average_rating numeric,
  previous_rating_count integer,
  previous_captured_at timestamptz,
  rating_change numeric,
  rating_count_change integer,
  stale boolean,
  rating_dropped boolean,
  low_star_review boolean
)
language sql
stable
security invoker
set search_path = public, pg_catalog
as $$
  with stores (store, sort) as (
    values ('ios', 1), ('android', 2), ('macos', 3)
  ),
  latest as (
    select distinct on (s.store)
      s.store, s.average_rating, s.rating_count, s.new_review_count,
      s.lowest_new_review_star, s.captured_at
    from public.store_rating_snapshots s
    order by s.store, s.captured_at desc, s.id
  ),
  paired as (
    select
      l.store, l.average_rating, l.rating_count, l.new_review_count,
      l.lowest_new_review_star, l.captured_at,
      p.average_rating as previous_average_rating,
      p.rating_count as previous_rating_count,
      p.captured_at as previous_captured_at,
      l.average_rating - p.average_rating as rating_change,
      st.sort
    from latest l
    join stores st on st.store = l.store
    left join lateral (
      select s.average_rating, s.rating_count, s.captured_at
      from public.store_rating_snapshots s
      where s.store = l.store
        and s.captured_at between l.captured_at - interval '14 days'
                              and l.captured_at - interval '6 days'
      order by s.captured_at desc, s.id
      limit 1
    ) p on true
  )
  select
    r.store,
    r.average_rating,
    r.rating_count,
    r.new_review_count,
    r.lowest_new_review_star::integer,
    r.captured_at,
    r.previous_average_rating,
    r.previous_rating_count,
    r.previous_captured_at,
    r.rating_change,
    r.rating_count - r.previous_rating_count,
    r.captured_at < now() - interval '8 days',
    coalesce(r.rating_change <= -0.2, false),
    coalesce(r.lowest_new_review_star <= 2, false)
  from paired r
  order by r.sort
$$;

comment on function public.metrics_store_ratings() is
  'The newest App Store, Mac App Store and Google Play rating reading per store with the '
  'previous week''s, the change, staleness and attention flags (ADR 0118).';

revoke execute on function public.metrics_store_ratings() from public, anon, authenticated;
grant execute on function public.metrics_store_ratings() to service_role;
