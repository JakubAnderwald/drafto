import { Q } from "@nozbe/watermelondb";
import type { Database } from "@nozbe/watermelondb";

import { contentTextFor } from "./content-text";
import type { Note } from "./models/note";

/** Notes filled per `database.write`, so the writer queue stays responsive. */
export const BACKFILL_CHUNK_SIZE = 200;

/**
 * Fills `notes.content_text` for rows that predate the column (schema v4,
 * ADR-0110). `addColumns` leaves it null and an incremental sync never re-pulls
 * an unchanged note, so without this an old note's body would be unsearchable.
 *
 * It writes with a raw single-column `UPDATE`, not `record.update()`: a model
 * update would also set `updated_at` and mark the row changed, re-sorting every
 * note list and pushing every note on the next sync. Cached records are patched
 * too, so a later rename of a cached note can't write the null back.
 *
 * Runs on every launch and is idempotent: once every row is filled it is one
 * empty query, and it fixes any row a write path missed. Never rejects; resolves
 * to the number of notes it filled.
 */
export async function backfillNoteContentText(database: Database): Promise<number> {
  let filled = 0;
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

        const updates = notes.map((note) => ({ note, text: contentTextFor(note.content) }));
        await database.adapter.unsafeExecute({
          sqls: updates.map(({ note, text }) => [
            "update notes set content_text = ? where id = ?",
            [text, note.id],
          ]),
        });
        for (const { note, text } of updates) {
          note._dangerouslySetRawWithoutMarkingColumnChange("content_text", text);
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
