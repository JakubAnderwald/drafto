-- search_notes_for_user: full-text note search for the MCP server (issue #485).
--
-- The MCP route authenticates an API key and then queries as the service role
-- (no user JWT), so auth.uid() is null there. The web search RPC,
-- public.search_notes (20260320000001_search_notebook_titles.sql), is
-- `security invoker` and filters on auth.uid(), so it finds nothing for that
-- caller. This function runs the same search for an explicit user id: it
-- matches the note title, the notebook name and the note's extracted text, and
-- returns the same columns, ranking and 50-row limit.
--
-- Keep the two bodies in step: a change to how search_notes matches, ranks or
-- snips belongs here too (docs/features/search.md).
--
-- search_query is a LIKE-escaped fragment: the caller (searchNotes in
-- apps/web/src/lib/api/mcp-tools.ts, via escapeLikePattern) backslash-escapes
-- `\`, `%` and `_`, so wildcard characters in a query match only themselves.
-- Every ILIKE names `escape '\'` to pin that contract. The snippet's position()
-- is a plain substring search, so it un-escapes the fragment first.
--
-- The content text is where the two bodies differ on purpose. Both read the
-- values extract_text_from_jsonb reads (`strict $.**.text`, joined by a space),
-- but that function returns each value's JSON form (value::text), where a line
-- break reads `\n`, a backslash `\\` and a quote `\"`. Matched there, `noodle`
-- finds a line that starts with "oodle", and `C:\tmp` doesn't find itself.
-- `#>> '{}'` returns the value's own characters instead, so a query matches
-- only text the note holds, and the snippet shows it unescaped. The shared
-- extractTextFromContent, which native search matches, builds the same text.
--
-- `security definer` with a caller-supplied user id would let any caller read
-- any user's notes, so only service_role may execute it. Postgres grants
-- EXECUTE to PUBLIC on creation and Supabase's default privileges grant it to
-- anon and authenticated, hence the explicit revoke from all three.

create or replace function public.search_notes_for_user(target_user_id uuid, search_query text)
returns table (
  id uuid,
  title text,
  notebook_id uuid,
  is_trashed boolean,
  trashed_at timestamptz,
  updated_at timestamptz,
  content_snippet text
)
language sql
security definer
stable
set search_path = public, pg_catalog
as $$
  with note_text as (
    select
      n.id,
      n.title,
      n.notebook_id,
      n.is_trashed,
      n.trashed_at,
      n.updated_at,
      nb.name as notebook_name,
      coalesce(
        (
          select string_agg(t.value #>> '{}', ' ')
          from jsonb_path_query(n.content, 'strict $.**.text') as t(value)
        ),
        ''
      ) as extracted_text
    from public.notes n
    join public.notebooks nb on nb.id = n.notebook_id
    where n.user_id = target_user_id
  ),
  terms as (
    select
      '%' || search_query || '%' as pattern,
      regexp_replace(search_query, '\\(.)', '\1', 'g') as literal
  )
  select
    nt.id,
    nt.title,
    nt.notebook_id,
    nt.is_trashed,
    nt.trashed_at,
    nt.updated_at,
    substring(
      nt.extracted_text,
      greatest(1, position(lower(q.literal) in lower(nt.extracted_text)) - 40),
      100
    ) as content_snippet
  from note_text nt
  cross join terms q
  where
    nt.title ilike q.pattern escape '\'
    or nt.notebook_name ilike q.pattern escape '\'
    or nt.extracted_text ilike q.pattern escape '\'
  order by
    case
      when nt.title ilike q.pattern escape '\' then 0
      when nt.notebook_name ilike q.pattern escape '\' then 1
      else 2
    end,
    nt.updated_at desc
  limit 50
$$;

comment on function public.search_notes_for_user(uuid, text) is
  'Note search (title, notebook name, content) for one user, for the MCP server '
  'with the service role. Takes a LIKE-escaped fragment. Mirrors search_notes. '
  'Service role only. See issue #485.';

revoke all on function public.search_notes_for_user(uuid, text) from public, anon, authenticated;
grant execute on function public.search_notes_for_user(uuid, text) to service_role;
