-- metrics_store_ratings() marks a reading stale after 7 days 6 hours (ADR 0133).
--
-- The job reads the stores on Sunday at 19:00 Warsaw time and the metrics email
-- goes out on Monday at 06:00 UTC. A reading a missed run left behind is then at
-- least 7 days 11 hours old, so an 8-day limit would let the email show it as
-- current. In a normal week a reading gets at most about 7 days 1.5 hours old
-- before the next one replaces it (the run takes about 20 minutes, and the
-- autumn clock change adds an hour), so 7 days 6 hours never marks a good one.
--
-- Only the stale limit differs from the definition in 20261210000001. The
-- signature is the same, so create or replace keeps the function's grants
-- (service_role only) and its comment. No table or row changes.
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
    r.captured_at < now() - interval '7 days 6 hours',
    coalesce(r.rating_change <= -0.2, false),
    coalesce(r.lowest_new_review_star <= 2, false)
  from paired r
  order by r.sort
$$;
