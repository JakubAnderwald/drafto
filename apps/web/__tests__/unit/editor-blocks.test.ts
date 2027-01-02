import { describe, expect, it } from "vitest";
import type { BlockNoteBlock } from "@drafto/shared";

import { toEditorBlocks } from "@/lib/editor-blocks";

describe("toEditorBlocks", () => {
  it("returns the same blocks for the editor", () => {
    const blocks: BlockNoteBlock[] = [
      {
        id: "p1",
        type: "paragraph",
        props: { textColor: "default" },
        content: [{ type: "text", text: "Hello", styles: { bold: true } }],
        children: [],
      },
    ];

    const editorBlocks = toEditorBlocks(blocks);

    expect(editorBlocks).toBe(blocks);
    expect(editorBlocks).toEqual(blocks);
  });

  it("handles an empty array", () => {
    expect(toEditorBlocks([])).toEqual([]);
  });
});
