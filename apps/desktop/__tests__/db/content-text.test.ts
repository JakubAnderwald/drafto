// Byte-identical in apps/{mobile,desktop}/__tests__/db/; keep the two in sync.
import { contentTextFor, contentTextOfParsed } from "@/db/content-text";

/** Structural tokens of BlockNote JSON that must never reach the search column. */
const STRUCTURAL_TOKENS = [
  "paragraph",
  "default",
  "left",
  "table",
  "textColor",
  "backgroundColor",
  "textAlignment",
  "styles",
  "https://",
  "example.com",
  "photo.png",
];

/** A BlockNote document with a styled paragraph, an inline link, a table and an image. */
const BLOCKNOTE_DOC = [
  {
    id: "block-1",
    type: "paragraph",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [
      { type: "text", text: "Hello world", styles: {} },
      {
        type: "link",
        href: "https://example.com/x",
        content: [{ type: "text", text: "site", styles: {} }],
      },
    ],
    children: [],
  },
  {
    id: "block-2",
    type: "table",
    props: { textColor: "default" },
    content: {
      type: "tableContent",
      columnWidths: [null, null],
      rows: [
        {
          cells: [
            {
              type: "tableCell",
              props: {
                backgroundColor: "default",
                textColor: "default",
                textAlignment: "left",
                colspan: 1,
                rowspan: 1,
              },
              content: [{ type: "text", text: "Alpha", styles: { bold: true } }],
            },
            {
              type: "tableCell",
              props: {
                backgroundColor: "default",
                textColor: "default",
                textAlignment: "left",
                colspan: 1,
                rowspan: 1,
              },
              content: [{ type: "text", text: "Beta", styles: {} }],
            },
          ],
        },
      ],
    },
    children: [],
  },
  {
    id: "block-3",
    type: "image",
    props: {
      backgroundColor: "default",
      textAlignment: "left",
      name: "photo.png",
      url: "https://example.com/photo.png",
      caption: "",
      showPreview: true,
      previewWidth: 512,
    },
    children: [],
  },
];

describe("contentTextFor", () => {
  it("keeps only the visible text of a serialized BlockNote document", () => {
    const text = contentTextFor(JSON.stringify(BLOCKNOTE_DOC));

    expect(text).toBe("Hello world site Alpha Beta");
  });

  it.each(STRUCTURAL_TOKENS)("drops the structural token %j", (token) => {
    const text = contentTextFor(JSON.stringify(BLOCKNOTE_DOC));

    expect(text).not.toContain(token);
  });

  it("extracts the text of a TipTap document too", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 1, textAlign: "left" },
          content: [{ type: "text", text: "Groceries" }],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "milk", marks: [{ type: "bold" }] },
            {
              type: "text",
              text: "eggs",
              marks: [{ type: "link", attrs: { href: "https://example.com" } }],
            },
          ],
        },
      ],
    };

    expect(contentTextFor(JSON.stringify(doc))).toBe("Groceries milk eggs");
  });

  it("returns null for null content", () => {
    expect(contentTextFor(null)).toBeNull();
  });

  it("returns null for undefined content", () => {
    expect(contentTextFor(undefined)).toBeNull();
  });

  it("returns an empty string for empty content, which isn't valid JSON", () => {
    expect(contentTextFor("")).toBe("");
  });

  it("returns content that isn't valid JSON unchanged, so it stays findable", () => {
    expect(contentTextFor("not json {")).toBe("not json {");
  });

  it("returns an empty string for a JSON document with no text nodes", () => {
    const emptyDoc = [
      {
        id: "block-1",
        type: "paragraph",
        props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
        content: [],
        children: [],
      },
    ];

    expect(contentTextFor(JSON.stringify(emptyDoc))).toBe("");
    expect(contentTextFor("[]")).toBe("");
  });

  it.each(["42", "true", "null", '"just words"'])(
    "returns the bare JSON value %s as its raw text, which the editor shows",
    (content) => {
      expect(contentTextFor(content)).toBe(content);
    },
  );

  it.each([
    '{"note":"plain words"}',
    '{"type":"paragraph","text":"plain words"}',
    '["plain words"]',
    '[{"text":"plain words"}]',
    "[1,2]",
  ])("returns JSON that isn't an editor document, %s, as its raw text", (content) => {
    expect(contentTextFor(content)).toBe(content);
  });
});

describe("contentTextOfParsed", () => {
  it("extracts the visible text of an already-parsed document", () => {
    expect(contentTextOfParsed(BLOCKNOTE_DOC, JSON.stringify(BLOCKNOTE_DOC))).toBe(
      "Hello world site Alpha Beta",
    );
  });

  it("returns an empty string for an empty array", () => {
    expect(contentTextOfParsed([], "[]")).toBe("");
  });

  it.each([42, true, "just words"])(
    "returns the serialized form of the bare JSON value %j",
    (value) => {
      expect(contentTextOfParsed(value, JSON.stringify(value))).toBe(JSON.stringify(value));
    },
  );

  it.each([{ note: "plain words" }, ["plain words"], [{ text: "plain words" }]])(
    "returns the serialized form of %j, which isn't an editor document",
    (value) => {
      expect(contentTextOfParsed(value, JSON.stringify(value))).toBe(JSON.stringify(value));
    },
  );

  it("extracts the text of an already-parsed TipTap document", () => {
    const doc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }],
    };

    expect(contentTextOfParsed(doc, JSON.stringify(doc))).toBe("Hi");
  });
});
