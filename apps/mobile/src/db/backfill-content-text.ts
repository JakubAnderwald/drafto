import { Q } from "@nozbe/watermelondb";
import type { Database } from "@nozbe/watermelondb";
import { setRawSanitized } from "@nozbe/watermelondb/RawRecord";

import { contentTextFor } from "./content-text";
import type { Note } from "./models/note";
import { notesTable } from "./schema";

/** Notes filled per `database.write`, so the writer queue stays responsive. */
export const BACKFILL_CHUNK_SIZE = 200;

/**
 * Fills `notes.content_text` for rows that predate the column (schema v4,
 * ADR-0110). `addColumns` leaves it null and an incremental sync never re-pulls
 * an unchanged note, so without this an old note's body would be unsearchable.
 *
 * It writes with a raw single-column `UPDATE`, not `record.update()`: a model
 * update would also set `updated_at` and mark the row changed, re-sorting every
 * note list and pushing every note on the next sync. The SQLite adapter writes
 * a record's whole raw row on a later `update()`, so the cached records are
 * patched too, or renaming one would write the null back.
 *
 * Runs on every launch and is idempotent: once every row is filled it is one
 * empty query. It fills only rows whose `content_text` is still null, so it can't
 * repair an edit that changed `content` without `contentText` (the old text isn't
 * null): every `content` write must set both. Never rejects; resolves to the
 * number of notes it filled.
 */
export async function backfillNoteContentText(database: Database): Promise<number> {
  let filled = 0;
  const seen = new Set<string>();
  try {
    for (;;) {
      const done = await database.write(async () => {
        const notes = await database
          .get<Note>("notes")
          .query(
            Q.where("content", Q.notEq(null)),
            Q.where("content_text", null),
            Q.take(BACKFILL_CHUNK_SIZE),
          )
          .fetch();
        if (notes.length === 0) return true;
        // A row the UPDATE already wrote must never come back; if one does,
        // stop rather than rewrite the same chunk forever.
        if (notes.some((note) => seen.has(note.id))) {
          console.warn("[Backfill] content_text rows were not updated; stopping");
          return true;
        }

        const updates = notes.map((note) => ({ note, text: contentTextFor(note.content) }));
        await database.adapter.unsafeExecute({
          sqls: updates.map(({ note, text }) => [
            "update notes set content_text = ? where id = ?",
            [text, note.id],
          ]),
        });
        for (const { note, text } of updates) {
          seen.add(note.id);
          // Not _dangerouslySetRawWithoutMarkingColumnChange: that one throws
          // outside create/update().
          setRawSanitized(note._raw, "content_text", text, notesTable.columns.content_text);
        }
        filled += notes.length;
        return notes.length < BACKFILL_CHUNK_SIZE;
      }, "backfillNoteContentText");
      if (done) break;
    }
  } catch (err) {
    console.warn("[Backfill] content_text backfill failed:", err);
  }
  return filled;
}
