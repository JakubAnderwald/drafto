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
-- Every ILIKE names `escape '\'` to pin that contract.
--
-- Titles and notebook names are plain text and match the fragment as given.
-- Content is matched against extract_text_from_jsonb, the extractor
-- search_notes uses, which joins each text node's JSON form (value::text): a
-- note's `C:\tmp` reads `"C:\\tmp"` there and its `"` reads `\"`. So the
-- content match looks for the query in that same form: it un-escapes the
-- fragment, JSON-encodes it without the enclosing quotes and LIKE-escapes the
-- result again. A body-only `C:\tmp` then finds its note, and a `\` query
-- doesn't match a note whose only backslashes are JSON's own.
--
-- Both sides of the content match hold each `\\` pair as one chr(1), which JSON
-- text never contains raw (it is written `\u0001`). Every `\` left then starts
-- an escape, so a match can't begin halfway through a pair: a `"` query (`\"`)
-- doesn't match a body that ends in a backslash (`\\"`). The snippet's
-- position() is a plain substring search for that same form, so it centres the
-- snippet on the match, and the snippet gets its `\\` pairs back.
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
      replace(public.extract_text_from_jsonb(n.content), '\\', chr(1)) as marked_text
    from public.notes n
    join public.notebooks nb on nb.id = n.notebook_id
    where n.user_id = target_user_id
  ),
  content_query as (
    select
      replace(
        left(right(to_jsonb(regexp_replace(search_query, '\\(.)', '\1', 'g'))::text, -1), -1),
        '\\',
        chr(1)
      ) as marked_literal
  ),
  terms as (
    select
      '%' || search_query || '%' as pattern,
      cq.marked_literal,
      '%' || replace(replace(replace(cq.marked_literal, '\', '\\'), '%', '\%'), '_', '\_') || '%'
        as content_pattern
    from content_query cq
  )
  select
    nt.id,
    nt.title,
    nt.notebook_id,
    nt.is_trashed,
    nt.trashed_at,
    nt.updated_at,
    replace(
      substring(
        nt.marked_text,
        greatest(1, position(lower(q.marked_literal) in lower(nt.marked_text)) - 40),
        100
      ),
      chr(1),
      '\\'
    ) as content_snippet
  from note_text nt
  cross join terms q
  where
    nt.title ilike q.pattern escape '\'
    or nt.notebook_name ilike q.pattern escape '\'
    or nt.marked_text ilike q.content_pattern escape '\'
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
