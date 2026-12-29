-- Keep the two 30-day cleanup functions off the Data API (issue #513).
--
-- public.cleanup_trashed_notes() (20260302000001_trash_auto_cleanup.sql) and
-- public.cleanup_note_content_history() (20260425000001_note_content_history.sql)
-- are SECURITY DEFINER, so they delete as their owner and bypass RLS for every
-- user. Postgres granted EXECUTE on both to PUBLIC when they were created,
-- Supabase's default privileges granted it to anon and authenticated directly
-- too, and PostgREST exposes every function in `public` the caller can execute as
-- POST /rest/v1/rpc/<name>. So anyone holding the published anon key could run
-- either global purge early, past the CRON_SECRET and admin checks of
-- /api/cron/cleanup-trash.
--
-- Who still runs them:
--
--   * pg_cron. The jobs `cleanup-trashed-notes` (daily 03:00 UTC) and
--     `cleanup-note-content-history` (daily 03:15 UTC) were scheduled by
--     migrations applied as `postgres`, so they run as `postgres`. `postgres`
--     owns both functions, and an owner keeps EXECUTE whatever is revoked from
--     PUBLIC and the API roles, so the revoke doesn't touch either job.
--   * service_role. /api/cron/cleanup-trash calls cleanup_trashed_notes()
--     through createAdminClient("web-cron"), only after its own cron-secret or
--     signed-in-admin check. Nothing in the apps calls
--     cleanup_note_content_history(); service_role keeps it so the two cleanup
--     functions share one access model.
--
-- The cleanup_trashed_notes() lines repeat 20261113000002_attachment_orphan_sweep.sql
-- on purpose: REVOKE and GRANT are idempotent, and this puts both cleanup
-- functions' grants in one place. Function bodies, schedules and the 30-day
-- retention windows are unchanged. No data is touched.

revoke all on function public.cleanup_trashed_notes() from public, anon, authenticated;
revoke all on function public.cleanup_note_content_history() from public, anon, authenticated;

grant execute on function public.cleanup_trashed_notes() to service_role;
grant execute on function public.cleanup_note_content_history() to service_role;
