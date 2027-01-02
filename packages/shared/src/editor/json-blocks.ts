import type { Json } from "../types/database";
import type { BlockNoteBlock } from "./types";

/**
 * The typed boundary between BlockNote blocks and the `notes.content` JSONB
 * column (`Json` in the `Database` type). These two functions hold the only
 * sanctioned casts at that boundary, so call sites don't need their own
 * `as unknown as` double casts.
 *
 * Why the casts can't be avoided: `BlockNoteBlock` is an interface whose
 * `props` is `Record<string, unknown>`, so TypeScript can't prove it fits
 * `Json`'s index signature, even though every value in it is plain JSON.
 *
 * Why they are safe: blocks come from `JSON.parse`, the database, the
 * converters in this package, or the web importers (`ticktick-to-blocks.ts`,
 * `enml-to-blocknote.ts` in `apps/web/src/lib/import/`). All of them build
 * only strings, numbers, booleans, `null`, arrays and plain objects, so no
 * functions, class instances or `undefined` array entries reach the column.
 * A new source of blocks must keep to that.
 */

/** Blocks as the `Json[]` value a `notes.content` insert or update takes. */
export function blocksToJson(blocks: BlockNoteBlock[]): Json[] {
  return blocks as unknown as Json[];
}

/**
 * Stored `notes.content` as blocks. The caller must already have checked the
 * value is an array. This is an assertion, not a validator: it doesn't check
 * each entry's shape. `normalizeBlocks` is the repair step for content that
 * may be malformed.
 */
export function jsonToBlocks(json: Json[]): BlockNoteBlock[] {
  return json as unknown as BlockNoteBlock[];
}
