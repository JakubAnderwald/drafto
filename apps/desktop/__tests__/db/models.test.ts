import type { Collection, Model } from "@nozbe/watermelondb";
import type { RawRecord } from "@nozbe/watermelondb/RawRecord";

import { Note } from "@/db/models/note";
import { Notebook } from "@/db/models/notebook";
import { Attachment } from "@/db/models/attachment";
import { notesTable } from "@/db/schema";

describe("Notebook model", () => {
  it("has correct table name", () => {
    expect(Notebook.table).toBe("notebooks");
  });

  it("has has_many association to notes", () => {
    expect(Notebook.associations).toEqual({
      notes: { type: "has_many", foreignKey: "notebook_id" },
    });
  });
});

describe("Note model", () => {
  it("has correct table name", () => {
    expect(Note.table).toBe("notes");
  });

  it("has belongs_to association to notebooks", () => {
    expect(Note.associations).toEqual(
      expect.objectContaining({
        notebooks: { type: "belongs_to", key: "notebook_id" },
      }),
    );
  });

  it("has has_many association to attachments", () => {
    expect(Note.associations).toEqual(
      expect.objectContaining({
        attachments: { type: "has_many", foreignKey: "note_id" },
      }),
    );
  });

  describe("contentText field (ADR-0110)", () => {
    // A Note over a raw record, as WatermelonDB builds one: the stub collection
    // carries only the schema the @field setter sanitizes against.
    function noteWithRaw(raw: Record<string, unknown>): Note {
      const collection = { schema: notesTable } as unknown as Collection<Model>;
      return new Note(collection, {
        id: "note-1",
        _status: "synced",
        _changed: "",
        ...raw,
      } as RawRecord);
    }

    it("reads the content_text column", () => {
      const note = noteWithRaw({ content: '[{"type":"paragraph"}]', content_text: "Hello" });
      expect(note.contentText).toBe("Hello");
      expect(note.content).toBe('[{"type":"paragraph"}]');
    });

    it("reads a null content_text as null", () => {
      expect(noteWithRaw({ content_text: null }).contentText).toBeNull();
    });

    it("writes the content_text column and marks it changed", () => {
      const note = noteWithRaw({ content_text: null });
      // @field setters only run inside a create/update builder.
      note._isEditing = true;
      note.contentText = "Hello world";
      note._isEditing = false;

      expect(note._raw).toEqual(expect.objectContaining({ content_text: "Hello world" }));
      expect((note._raw as unknown as { _changed: string })._changed).toBe("content_text");
    });
  });
});

describe("Attachment model", () => {
  it("has correct table name", () => {
    expect(Attachment.table).toBe("attachments");
  });

  it("has belongs_to association to notes", () => {
    expect(Attachment.associations).toEqual({
      notes: { type: "belongs_to", key: "note_id" },
    });
  });
});
