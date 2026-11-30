# 0110 — Native Search Matches a Derived Plain-Text Column, Not Raw Note JSON

- **Status**: Accepted
- **Date**: 2026-11-30
- **Authors**: Dark factory (issue #488), approved by Jakub

## Context

Mobile (iOS/Android) and desktop (macOS) search runs against the local WatermelonDB (`use-search.ts`, identical in both apps). `notes.content` there holds the note's serialized BlockNote JSON, and the hook ran `Q.like("%term%")` straight against it. Every note's JSON contains structural tokens such as `"type":"paragraph"`, `"textColor":"default"`, `"textAlignment":"left"`, table and image block types, URLs and attachment paths, so a search for "paragraph", "default", "left" or "table" matched nearly every note. Web never had this problem: its `search_notes` RPC extracts `$.**.text` with `extract_text_from_jsonb` before matching, and `packages/shared`'s `extractTextFromContent` is the TypeScript equivalent.

The hook also ran on every keystroke, with no debounce and no limit: a leading-wildcard `LIKE` over every note's full JSON plus a notebooks join per character typed. Web debounces 300 ms and caps results at 50.

## Decision

- **A local-only derived column.** WatermelonDB schema v4 adds an optional `notes.content_text` column on both apps, through an `addColumns` migration. It holds the note's visible text, from `contentTextFor(content)` (`src/db/content-text.ts`, byte-identical in both apps), which calls the shared `extractTextFromContent`. Content that isn't valid JSON is stored as-is, so a malformed note stays findable.
- **Every local `content` write sets it in the same update**: the editors' autosave and attachment insert, note creation (`null`), and the sync pull mapping (`mapNoteRow`, from the jsonb it already has). When a sync conflict keeps this device's `content`, the `conflictResolver` derives `content_text` from it again: an edit that keeps the visible text (bold, a heading) changes `content` but not `content_text`, so only `content` is in `_changed`, and WatermelonDB's resolution would otherwise take the remote `content_text`. The column never leaves the device: both apps' `pushNoteChanges` send an explicit column list. Supabase has no such column; the server keeps deriving text at query time.
- **A per-launch, silent backfill** (`backfillNoteContentText`, `src/db/backfill-content-text.ts`) fills rows that predate the column, since an incremental sync never re-pulls an unchanged note. `DatabaseProvider` starts it on mount. It reads notes with non-null `content` and null `content_text` in chunks of 200, one `database.write` per chunk, and writes each with a raw single-column `UPDATE` through `database.adapter.unsafeExecute`, then patches the cached record's raw row with `setRawSanitized` (`_dangerouslySetRawWithoutMarkingColumnChange` throws outside `create`/`update`), because the SQLite adapter writes a record's whole raw row on a later update. It stops if a written row comes back, so it can't loop. It never rejects. Once every row is filled it is one empty query. It only ever fills rows whose `content_text` is still null, so it also catches a note a future write path creates with `content` but no `contentText`, never an existing note whose `content` was edited without it.
- **`useSearch` matches `content_text`** instead of `content` (title and notebook-name matching, `updated_at desc` ordering and trashed notes unchanged), **waits 300 ms** after the last change before querying, and **appends `Q.take(50)`**, matching web.

## Consequences

- **Positive**: native search matches what the user can see, the same text web searches. Typing no longer runs a query per keystroke, and a broad term returns at most 50 notes. No server change, no Supabase migration, no new dependency.
- **Negative**: a second copy of each note's text on the device (roughly the size of its visible text). Every new local write path for `content` must also set `contentText`, and that invariant is the only safeguard for edits: a path that changes an existing note's `content` without it leaves the old text in `content_text`, which isn't null, so the backfill never selects the row and search keeps matching the old body until the next write that sets both. The backfill only fills rows still null, such as a note created with `content` but no `contentText`, at the next launch. The first launch after the upgrade extracts text from every local note once.
- **Neutral**: the backfill relies on two lower-level WatermelonDB APIs (`adapter.unsafeExecute` with SQL, and `setRawSanitized` on a cached record's `_raw`) because `record.update()` always sets `updated_at` and marks the row changed: a model update would re-sort every note list and push every note to Supabase on the next sync. A WatermelonDB upgrade should re-check both. Neither notifies query observers, so a search left open during the first post-upgrade launch shows backfilled matches only once its query runs again. Text nodes are joined with spaces, so a word split across marks ("He**llo**") is stored as "He llo", exactly as the server's extractor sees it.

## Alternatives Considered

- **Backfill through `record.update()`**: rejected. It bumps every note's `updated_at` and marks it for push, which reorders lists, pushes every note on the next sync and can run into the content quota.
- **Backfill in the migration step with SQLite `json_tree`**: rejected. It duplicates the extraction logic the shared helper already owns, and JSON1 isn't guaranteed in every platform's SQLite build (and LokiJS, used in tests, has no SQL).
- **Extract text at query time in JS** (load every note and filter): rejected. It moves the full-table scan into JS on every search and loses WatermelonDB's reactive query.
- **SQLite FTS5**: out of scope for this fix (ADR 0012's revisit conditions still apply), and it would need a native-side virtual table that WatermelonDB doesn't manage.
