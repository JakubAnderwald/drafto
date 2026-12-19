import type { Block } from "@blocknote/core";
import type { BlockNoteBlock } from "@drafto/shared";

/**
 * Shared `BlockNoteBlock[]` as the `@blocknote/core` `Block[]` the web editor's
 * `initialContent` takes. This is the one cast between the two types; it lives
 * in `apps/web` because `@blocknote/core` is a web-only dependency.
 *
 * `BlockNoteBlock` is the shared package's loose, JSON-shaped description of
 * the same blocks: `type` is a plain string and `props` an open record, where
 * `Block` is a union keyed by block type. Content reaches the editor through
 * `normalizeBlocks`, which puts it in the shape BlockNote stores, so the
 * runtime value already is what the editor expects.
 */
export function toEditorBlocks(blocks: BlockNoteBlock[]): Block[] {
  return blocks as unknown as Block[];
}
