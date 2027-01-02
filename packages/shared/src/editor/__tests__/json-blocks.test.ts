import { describe, expect, it } from "vitest";

import { blocksToJson, jsonToBlocks } from "../json-blocks";
import type { BlockNoteBlock } from "../types";

const blocks: BlockNoteBlock[] = [
  {
    id: "p1",
    type: "paragraph",
    props: { textColor: "default", textAlignment: "left" },
    content: [
      { type: "text", text: "Bold ", styles: { bold: true } },
      {
        type: "link",
        href: "https://drafto.eu",
        content: [{ type: "text", text: "Drafto", styles: {} }],
      },
    ],
    children: [
      {
        id: "c1",
        type: "bulletListItem",
        content: [{ type: "text", text: "nested", styles: { italic: true } }],
        children: [],
      },
    ],
  },
  {
    id: "t1",
    type: "table",
    content: {
      type: "tableContent",
      rows: [
        {
          cells: [
            [{ type: "text", text: "legacy cell", styles: {} }],
            {
              type: "tableCell",
              props: { backgroundColor: "default" },
              content: [{ type: "text", text: "wrapped cell", styles: {} }],
            },
          ],
        },
      ],
    },
  },
  {
    id: "i1",
    type: "image",
    props: { url: "attachment://user/note/photo.png", caption: "", previewWidth: 512 },
  },
];

describe("blocksToJson / jsonToBlocks", () => {
  it("round-trips blocks unchanged", () => {
    const json = blocksToJson(blocks);
    expect(jsonToBlocks(json)).toEqual(blocks);
  });

  it("returns the same array instead of copying it", () => {
    const json = blocksToJson(blocks);
    expect(json).toBe(blocks);
    expect(jsonToBlocks(json)).toBe(blocks);
  });

  it("produces a value that survives JSON serialization unchanged", () => {
    const json = blocksToJson(blocks);
    const reparsed = JSON.parse(JSON.stringify(json)) as typeof json;
    expect(reparsed).toEqual(json);
    expect(jsonToBlocks(reparsed)).toEqual(blocks);
  });

  it("handles an empty array", () => {
    expect(blocksToJson([])).toEqual([]);
    expect(jsonToBlocks([])).toEqual([]);
  });
});
