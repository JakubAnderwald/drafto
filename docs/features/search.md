# Search

**Status:** shipped **Updated:** 2026-12-27

## What it is

Cross-notebook search over the user's notes by title, body text, and notebook name. A keyboard-triggered overlay on web and desktop, a dedicated search screen on mobile (`apps/mobile/app/search.tsx`) opened from the tab header's search button. Results include trashed notes, with title matches ranked first.

On mobile, Search opens as a modal. On iOS that is a sheet, and a note opened from it becomes a second sheet on top: react-native-screens presents every screen pushed over a modal as a modal. A sheet's first screen has no back button, so both sheets get a close button (`HeaderCloseButton`, set in `apps/mobile/app/_layout.tsx`). Whether a screen is above a modal is read from the navigation stack (`isAboveModal` in `apps/mobile/src/lib/sheet-presentation.ts`), so a note that reaches the stack from a link while Search is open gets one too. Closing the note returns to the results. Android shows both as ordinary screens with a back arrow. In a sheet the editor starts lower than the header height alone, so its keyboard offset is worked out from the view's height (`useKeyboardVerticalOffset`: window height minus view height, since both a pushed screen and a sheet reach the bottom of the window). Measuring the view's position doesn't work there: under Fabric, `measureInWindow` reads React's layout, which doesn't know where the sheet sits. Without the right offset the attachment row and formatting toolbar end up behind the keyboard.

## Current state

Shipped on all four platforms (web, iOS, Android, macOS).

- **Web**: `GET /api/notes/search?q=...` calls the `search_notes` Postgres RPC. The search overlay debounces input at 300 ms and cancels in-flight requests via `AbortController`.
- **Mobile and desktop**: search runs entirely against the local WatermelonDB using `Q.like` across `notes.title`, `notes.content_text`, and joined `notebooks.name`. `content_text` is a local-only column (schema v4) holding the note's visible text, extracted from the BlockNote JSON in `notes.content` by the shared `extractTextFromContent`, so an editor document's structural tokens such as `paragraph`, `default` or `textColor` never match. Content that isn't an editor document (not valid JSON, or JSON of another shape such as `{"paragraph":"hello"}`) is stored verbatim, as desktop's note loader shows it, so its keys can match ([ADR-0110](../adr/0110-native-search-derived-content-text.md)). The hook (`use-search.ts`, identical in both apps) waits 300 ms after the last keystroke before querying and returns at most 50 notes, ordered by `updated_at desc` alone (web ranks title, then notebook, then content matches first, and orders by `updated_at desc` within each). No network round-trip, so it works fully offline.
- **Server implementation** (web): `extract_text_from_jsonb` recursively pulls `$.**.text` from the BlockNote/TipTap JSONB and `search_notes` ILIKEs against title, extracted text, and notebook name. Results are `auth.uid()`-scoped via `security invoker`, capped at 50, ordered title-match → notebook-match → content-match → `updated_at desc`.
- **MCP** (web server): the `search_notes` tool (`searchNotes` in `apps/web/src/lib/api/mcp-tools.ts`) calls `search_notes_for_user(target_user_id, search_query)` with the API key owner's id. The MCP route queries as the service role, where `auth.uid()` is null, so it can't use `search_notes`. `search_notes_for_user` mirrors its body, filtered on `target_user_id`: it searches the same fields and has the same columns, ranking and 50-row cap. It is `security definer` and only `service_role` may execute it. The tool escapes the query with `escapeLikePattern` (`apps/web/src/lib/search-query.ts`), and the RPC's `ILIKE`s use `escape '\'`, so `%`, `_` and `\` match literally. Its content text differs from web's on purpose: it reads the same `$.**.text` values as `extract_text_from_jsonb`, but as their own characters (`#>> '{}'`), joined by a space like the native `content_text`. `extract_text_from_jsonb` returns each value's JSON form, where a line break reads `\n`, a backslash `\\` and a quote `\"`, so web search can match the letters of an escape (`noodle` finds a line starting with "oodle"), can't find `C:\tmp` in a body, and shows the escapes in its snippet. The web route passes its query to `search_notes` unescaped, so there `%` and `_` act as wildcards ([MCP server](./mcp-server.md)).
- **Not** `tsvector`/GIN. Plain `ILIKE` with no index — see ADR 0012 for the rationale and revisit conditions.
- **Untitled notes**: a note without a title is stored as `Untitled` (or blank) and shown translated, "Bez tytułu" in Polish. When the query is part of the title on screen, in any letter case, search adds those notes on every platform. The rule is `queryMatchesUntitled`, next to `displayNoteTitle` in `packages/shared/src/notes/note-title.ts`. It is never true in English, where the stored title is the one on screen. Only notes stored with exactly one of `UNTITLED_STORED_TITLES` are added, so "Untitled" in another note's text or title doesn't count.
  - **Mobile and desktop** add one condition to the same local query, so it works offline.
  - **Web**: the route takes the language from the request (the `drafto_lang` cookie, then `Accept-Language`), reads the user's 50 newest untitled notes next to `search_notes`, and merges them as title matches (`mergeUntitledNotes`), capped at 50.
- Snippets: the server returns a ~100-char substring centered on the first content hit.

## Code paths

| Concern                                        | Path                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Search RPC + JSONB text extraction             | `supabase/migrations/20260314000001_search_function.sql`                                                  |
| Extend search to notebook titles               | `supabase/migrations/20260320000001_search_notebook_titles.sql`                                           |
| MCP search RPC (`search_notes_for_user`)       | `supabase/migrations/20270102000001_search_notes_for_user.sql`                                            |
| MCP `search_notes` tool + query escaping       | `apps/web/src/lib/api/mcp-tools.ts` (`searchNotes`), `apps/web/src/lib/search-query.ts`                   |
| MCP search dev live test                       | `apps/web/__tests__/integration/mcp-search.live.test.ts` (`pnpm test:live:supabase -- --only mcp-search`) |
| Web API route                                  | `apps/web/src/app/api/notes/search/route.ts`                                                              |
| Web merge of untitled notes                    | `apps/web/src/lib/search-results.ts`                                                                      |
| When a query matches the title on screen       | `queryMatchesUntitled` in `packages/shared/src/notes/note-title.ts`                                       |
| Web search overlay UI (debounced, cancelable)  | `apps/web/src/components/search/search-overlay.tsx`                                                       |
| Web overlay invocation + notebook list         | `apps/web/src/components/layout/app-shell.tsx`                                                            |
| Mobile search tab screen                       | `apps/mobile/app/search.tsx`                                                                              |
| Mobile search hook (WatermelonDB `Q.like`)     | `apps/mobile/src/hooks/use-search.ts`                                                                     |
| Native searchable text (`notes.content_text`)  | `apps/{mobile,desktop}/src/db/content-text.ts`, set at every local `content` write and in `sync.ts`       |
| Native backfill of `content_text` (per launch) | `apps/{mobile,desktop}/src/db/backfill-content-text.ts`, started by `database-provider.tsx`               |
| Desktop search overlay                         | `apps/desktop/src/components/search/search-overlay.tsx`                                                   |
| Desktop search hook                            | `apps/desktop/src/hooks/use-search.ts`                                                                    |
| Shared text extractor (parity with server RPC) | `packages/shared/src/editor/extract-text.ts`                                                              |
| Web unit tests (API, merge)                    | `apps/web/__tests__/unit/notes-search.test.ts`, `search-results.test.ts`                                  |
| Web integration test (overlay)                 | `apps/web/__tests__/integration/search-overlay.test.tsx`                                                  |
| Web E2E                                        | `apps/web/e2e/search.spec.ts`, `polish.spec.ts` (an untitled note)                                        |
| Mobile sheet close buttons (iOS)               | `apps/mobile/app/_layout.tsx`, `apps/mobile/src/components/navigation/header-close-button.tsx`            |
| Mobile unit test                               | `apps/mobile/__tests__/hooks/use-search.test.ts`, `apps/mobile/__tests__/screens/search.test.tsx`         |
| Mobile E2E                                     | `apps/mobile/e2e/search.yaml` (Android, iOS), `apps/mobile/e2e/ios-only/search.yaml` (iOS)                |
| Desktop tests                                  | `apps/desktop/__tests__/hooks/use-search.test.ts`, `__tests__/components/search-overlay.test.tsx`         |

## Related ADRs

- [0012 — Search Implementation](../adr/0012-search-implementation.md)
- [0110 — Native Search Matches a Derived Plain-Text Column, Not Raw Note JSON](../adr/0110-native-search-derived-content-text.md)

## Cross-platform notes

- **Two implementations, one UX**: web uses a server RPC, mobile/desktop use WatermelonDB queries. Keeping result ranking visually consistent is manual — the ordering rules live in two places.
- **Offline coverage**: mobile and desktop search works offline against the local DB. Web does not. When the request fails (no network, or a non-OK response), the overlay shows "Search failed — try again" with a Retry button instead of "No notes found", and reports the failure to Sentry without the query text. Retry, or Enter in the search box while the error shows, runs the same search again.
- **Content extraction**: the server uses `jsonb_path_query(content, 'strict $.**.text')`; mobile/desktop match `notes.content_text`, which `extractTextFromContent` fills with the same `text` values. In an editor document, a word that only appears inside a JSON key or prop (not a `text` value) matches nowhere. Content that isn't an editor document is the exception: native search stores and matches it verbatim, keys included, while the server still matches only its `text` values, so the two can differ for it. Every local write of `content` must also set `contentText` via `contentTextFor` (the sync `conflictResolver` re-derives it when this device's `content` wins a conflict); the per-launch backfill (raw single-column `UPDATE`, so `updated_at` and the sync state are untouched, then a change notification per chunk, so an open search re-runs) fills only rows whose `content_text` is still null: rows that predate the column, or a note created with `content` but no `contentText`. It can't fix an edit that changed `content` without `contentText`, because the old text isn't null, so setting both in the same write is the only safeguard for edits ([ADR-0110](../adr/0110-native-search-derived-content-text.md)).
- **Trash**: all three implementations include trashed notes in results; the UI is responsible for marking them visually.
- **Query limits**: the web API enforces `q.length <= 200` (`MAX_SEARCH_QUERY_LENGTH` in `apps/web/src/lib/search-query.ts`), and the web overlay's input has the same `maxLength`, so a long paste is cut to 200 characters instead of failing. Mobile/desktop have no length cap, but debounce 300 ms and cap results at 50 like web; empty/whitespace queries return zero results everywhere, immediately.

## Modifying safely

- Invariants:
  - `search_notes` is `security invoker` — it relies on RLS and `auth.uid()` scoping. Do not change to `security definer` without re-adding an explicit user filter.
  - `search_notes_for_user` is `security definer` and returns any user's notes for the id it is given, so `EXECUTE` stays with `service_role` alone (revoked from `public`, `anon` and `authenticated`).
  - Result cap: 50 rows (web `search_notes` and `SEARCH_RESULT_LIMIT` in `search-results.ts`, MCP `search_notes_for_user`, and `SEARCH_RESULT_LIMIT` in the native `use-search.ts`). Changing this requires reviewing overlay rendering and test fixtures.
  - Web rank order (titles → notebook names → content → `updated_at desc`) is user-observable and tested. Mobile/desktop order by `updated_at desc` alone.
  - `extract_text_from_jsonb` must stay `immutable` to remain inlineable; breaking this will regress search latency further.
  - Mobile/desktop `sanitizeLikeString` usage prevents user input from being interpreted as `Q.like` wildcards — keep it.
  - Mobile/desktop: any new code that writes `notes.content` locally must set `contentText = contentTextFor(content)` in the same update. `content_text` is local-only and must never be added to `pushNoteChanges`.
- Tests that catch regressions:
  - `apps/web/__tests__/unit/notes-search.test.ts` — auth, query validation, RPC shape, untitled notes by language.
  - `apps/web/__tests__/unit/search-results.test.ts` — merge order, no duplicates, the cap.
  - `packages/shared/__tests__/note-title.test.ts` — when a query matches the title on screen.
  - `apps/web/__tests__/integration/mcp-search.live.test.ts` — MCP `search_notes` against `search_notes_for_user` on dev (a dev live test).
  - `scripts/__tests__/search-notes-for-user.test.mjs` — runs the `search_notes_for_user` migration in PGlite: matching, ranking, the snippet, literal `%`, `_` and `\`, line breaks and other characters JSON escapes, per-user scoping and its grants. Part of the Scripts row (`cd scripts && pnpm test`).
  - `apps/web/__tests__/integration/search-overlay.test.tsx` — debounce, abort, keyboard nav, the failed-search state and Retry.
  - `apps/web/e2e/search.spec.ts`, `apps/mobile/e2e/search.yaml`.
  - `apps/mobile/__tests__/hooks/use-search.test.ts`, `apps/desktop/__tests__/hooks/use-search.test.ts` — debounce, result cap, `content_text` clause.
  - `apps/{mobile,desktop}/__tests__/db/search-content-text.test.ts` — on a real LokiJS database, structural tokens don't match and body text does, and untitled notes are found in Polish only.
  - `apps/{mobile,desktop}/__tests__/db/content-text.test.ts`, `backfill-content-text.test.ts`.
- Files that must change together:
  - `search_notes` and `search_notes_for_user` → their SQL bodies must change together: a new migration that changes how one matches, ranks or builds snippets replaces both.
  - Changing the JSONB content shape (see Editor brief) → update `extract_text_from_jsonb` and the same JSON path in `search_notes_for_user` in a new migration, and the shared `extractTextFromContent` (native `content_text` follows it on the next write; existing rows keep the old extraction until rewritten).
  - Adding a new searchable field (e.g., tags) → new migration for `search_notes` and `search_notes_for_user`, new column in WatermelonDB schema, updated `use-search.ts` on mobile + desktop, updated API route response typing.
  - Switching to `tsvector`/GIN (per ADR 0012's revisit conditions) → new migration, updated RPC, update ADR with a superseding entry.

## Verify

```bash
# Apply search migrations locally (dev project)
pnpm supabase:link:dev && pnpm supabase:push

# Web unit + integration + E2E
cd apps/web && pnpm test -- notes-search search-overlay
set -a && source apps/web/.env.local && set +a && cd apps/web && pnpm test:e2e -- search.spec.ts

# Mobile (unit + Maestro)
cd apps/mobile && pnpm test -- use-search
maestro test apps/mobile/e2e/search.yaml --platform android
maestro test apps/mobile/e2e/search.yaml --platform ios
maestro test apps/mobile/e2e/ios-only/search.yaml --platform ios -e RUN_ID=$(date +%s)

# Desktop
cd apps/desktop && pnpm test -- use-search search-overlay

# MCP search_notes against dev (interactive sessions only)
pnpm test:live:supabase -- --only mcp-search
```
