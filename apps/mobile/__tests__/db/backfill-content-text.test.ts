// Byte-identical in apps/{mobile,desktop}/__tests__/db/; keep the two in sync.
import { Q } from "@nozbe/watermelondb";
import type { Database } from "@nozbe/watermelondb";

import { BACKFILL_CHUNK_SIZE, backfillNoteContentText } from "@/db/backfill-content-text";
import { contentTextFor } from "@/db/content-text";

const UPDATE_SQL = "update notes set content_text = ? where id = ?";

type FakeNote = {
  id: string;
  content: string | null;
  _raw: { id: string; content_text: string | null };
  _dangerouslySetRawWithoutMarkingColumnChange: jest.Mock<void, [string, string | null]>;
  update: jest.Mock;
  prepareUpdate: jest.Mock;
};

type SqlOperations = { sqls: [string, unknown[]][] };

type Notification = [string, { record: FakeNote; type: string }[]][];

function makeNote(id: string, content: string | null): FakeNote {
  return {
    id,
    content,
    _raw: { id, content_text: null },
    // Like the real Model's, it throws outside create/update().
    _dangerouslySetRawWithoutMarkingColumnChange: jest.fn<void, [string, string | null]>(() => {
      throw new Error("Not allowed to change record outside of create/update()");
    }),
    update: jest.fn(),
    prepareUpdate: jest.fn(),
  };
}

function blockNote(text: string): string {
  return JSON.stringify([
    {
      id: `block-${text}`,
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text, styles: {} }],
      children: [],
    },
  ]);
}

function makeNotes(count: number, prefix: string): FakeNote[] {
  return Array.from({ length: count }, (_, i) =>
    makeNote(`${prefix}-${i}`, blockNote(`${prefix} body ${i}`)),
  );
}

/**
 * A fake database whose `notes` query hands out one chunk per fetch, in order,
 * and then empty chunks. `write` runs its work inline, as WatermelonDB's writer
 * queue does when nothing else is queued.
 */
function makeDb(chunks: FakeNote[][]) {
  const remaining = [...chunks];
  const query = jest.fn<{ fetch: () => Promise<FakeNote[]> }, unknown[]>(() => ({
    fetch: async () => remaining.shift() ?? [],
  }));
  const get = jest.fn<{ query: typeof query }, [string]>(() => ({ query }));
  const write = jest.fn<Promise<unknown>, [() => Promise<unknown>, string?]>((work) => work());
  const unsafeExecute = jest.fn<Promise<void>, [SqlOperations]>().mockResolvedValue(undefined);
  const notify = jest.fn<void, [Notification]>();
  const fake = { write, get, adapter: { unsafeExecute }, _notify: notify };
  return { database: fake as unknown as Database, write, get, query, unsafeExecute, notify };
}

function updatedNotification(notes: FakeNote[]): Notification {
  return [["notes", notes.map((record) => ({ record, type: "updated" }))]];
}

function expectedSqls(notes: FakeNote[]): SqlOperations {
  return { sqls: notes.map((note) => [UPDATE_SQL, [contentTextFor(note.content), note.id]]) };
}

let warnSpy: jest.SpyInstance;

beforeEach(() => {
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("backfillNoteContentText", () => {
  it("queries notes with content but no content_text, one chunk at a time", async () => {
    const { database, get, query } = makeDb([[makeNote("n1", blockNote("Hello"))]]);

    await backfillNoteContentText(database);

    expect(get).toHaveBeenCalledWith("notes");
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]).toEqual([
      Q.where("content", Q.notEq(null)),
      Q.where("content_text", null),
      Q.take(BACKFILL_CHUNK_SIZE),
    ]);
  });

  it("runs each chunk inside a described database.write", async () => {
    const { database, write } = makeDb([[makeNote("n1", blockNote("Hello"))]]);

    await backfillNoteContentText(database);

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.any(Function), "backfillNoteContentText");
  });

  it("fills content_text with a raw single-column UPDATE per note", async () => {
    const notes = [
      makeNote("n1", blockNote("Hello world")),
      makeNote("n2", blockNote("Shopping list")),
    ];
    const { database, unsafeExecute } = makeDb([notes]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(2);
    expect(unsafeExecute).toHaveBeenCalledTimes(1);
    expect(unsafeExecute).toHaveBeenCalledWith({
      sqls: [
        [UPDATE_SQL, ["Hello world", "n1"]],
        [UPDATE_SQL, ["Shopping list", "n2"]],
      ],
    });
    expect(unsafeExecute).toHaveBeenCalledWith(expectedSqls(notes));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("patches each cached record's raw row without marking the column changed", async () => {
    const notes = [makeNote("n1", blockNote("Hello world")), makeNote("n2", blockNote("Second"))];
    const { database } = makeDb([notes]);

    await backfillNoteContentText(database);

    expect(notes[0]._raw.content_text).toBe("Hello world");
    expect(notes[1]._raw.content_text).toBe("Second");
    // The model setter throws outside update(), so the backfill must not use it.
    expect(notes[0]._dangerouslySetRawWithoutMarkingColumnChange).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("never updates a record through the model, so updated_at and sync state stay put", async () => {
    const notes = makeNotes(3, "model");
    const { database } = makeDb([notes]);

    await backfillNoteContentText(database);

    for (const note of notes) {
      expect(note.update).not.toHaveBeenCalled();
      expect(note.prepareUpdate).not.toHaveBeenCalled();
    }
  });

  it("keeps going while chunks come back full, and returns the total filled", async () => {
    const fullChunk = makeNotes(BACKFILL_CHUNK_SIZE, "full");
    const shortChunk = makeNotes(3, "short");
    const { database, write, query, unsafeExecute } = makeDb([fullChunk, shortChunk]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(BACKFILL_CHUNK_SIZE + 3);
    expect(write).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(2);
    expect(unsafeExecute).toHaveBeenCalledTimes(2);
    expect(unsafeExecute).toHaveBeenNthCalledWith(1, expectedSqls(fullChunk));
    expect(unsafeExecute).toHaveBeenNthCalledWith(2, expectedSqls(shortChunk));
    for (const note of [...fullChunk, ...shortChunk]) {
      expect(note._raw.content_text).toBe(contentTextFor(note.content));
    }
  });

  it("stops at an empty chunk after a full one", async () => {
    const fullChunk = makeNotes(BACKFILL_CHUNK_SIZE, "full");
    const { database, write, unsafeExecute } = makeDb([fullChunk, []]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(BACKFILL_CHUNK_SIZE);
    expect(write).toHaveBeenCalledTimes(2);
    expect(unsafeExecute).toHaveBeenCalledTimes(1);
  });

  it("is a no-op once every row is filled", async () => {
    const { database, write, query, unsafeExecute } = makeDb([[]]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(unsafeExecute).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("stores the raw string of content that isn't valid JSON", async () => {
    const malformed = makeNote("bad", "not json {");
    const { database, unsafeExecute } = makeDb([[malformed]]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(1);
    expect(unsafeExecute).toHaveBeenCalledWith({ sqls: [[UPDATE_SQL, ["not json {", "bad"]]] });
    expect(malformed._raw.content_text).toBe("not json {");
  });

  it("resolves and warns instead of rejecting when the UPDATE fails", async () => {
    const notes = makeNotes(2, "fail");
    const { database, unsafeExecute } = makeDb([notes]);
    const failure = new Error("disk I/O error");
    unsafeExecute.mockRejectedValueOnce(failure);

    await expect(backfillNoteContentText(database)).resolves.toBe(0);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/^\[Backfill\]/);
    expect(warnSpy.mock.calls[0][1]).toBe(failure);
    for (const note of notes) {
      expect(note._raw.content_text).toBeNull();
    }
  });

  it("stops instead of looping when a chunk comes back unchanged", async () => {
    const stuck = makeNotes(BACKFILL_CHUNK_SIZE, "stuck");
    // An UPDATE that wrote nothing would hand the same rows back every time.
    const { database, write, unsafeExecute, notify } = makeDb([stuck, stuck, stuck]);

    const filled = await backfillNoteContentText(database);

    expect(filled).toBe(BACKFILL_CHUNK_SIZE);
    expect(write).toHaveBeenCalledTimes(2);
    expect(unsafeExecute).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/^\[Backfill\].*not updated/);
  });

  it("notifies each filled chunk as updated notes, once the raw rows are patched", async () => {
    const fullChunk = makeNotes(BACKFILL_CHUNK_SIZE, "full");
    const shortChunk = makeNotes(2, "short");
    const { database, notify } = makeDb([fullChunk, shortChunk]);
    // Observers re-run their queries inside the notification, so the filled
    // text has to be on the cached rows by then.
    const patchedWhenNotified: boolean[] = [];
    notify.mockImplementation((changes) => {
      patchedWhenNotified.push(
        changes[0][1].every(({ record }) => record._raw.content_text !== null),
      );
    });

    await backfillNoteContentText(database);

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenNthCalledWith(1, updatedNotification(fullChunk));
    expect(notify).toHaveBeenNthCalledWith(2, updatedNotification(shortChunk));
    expect(patchedWhenNotified).toEqual([true, true]);
  });

  it("sends no notification when no row needs filling", async () => {
    const { database, notify } = makeDb([[]]);

    await backfillNoteContentText(database);

    expect(notify).not.toHaveBeenCalled();
  });

  it("sends no notification for a chunk whose UPDATE failed", async () => {
    const { database, unsafeExecute, notify } = makeDb([makeNotes(2, "fail")]);
    unsafeExecute.mockRejectedValueOnce(new Error("disk I/O error"));

    await backfillNoteContentText(database);

    expect(notify).not.toHaveBeenCalled();
  });

  it("yields to the event loop after a full chunk, outside database.write", async () => {
    const { database, write } = makeDb([makeNotes(BACKFILL_CHUNK_SIZE, "full"), makeNotes(2, "b")]);
    let writing = false;
    write.mockImplementation(async (work) => {
      writing = true;
      try {
        return await work();
      } finally {
        writing = false;
      }
    });
    const yieldedInsideWrite: boolean[] = [];
    const timeoutSpy = jest.spyOn(globalThis, "setTimeout");
    timeoutSpy.mockImplementation(((handler: () => void) => {
      yieldedInsideWrite.push(writing);
      handler();
      return 0;
    }) as unknown as typeof setTimeout);

    try {
      await backfillNoteContentText(database);

      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 0);
      expect(yieldedInsideWrite).toEqual([false]);
      expect(write).toHaveBeenCalledTimes(2);
      expect(timeoutSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
        write.mock.invocationCallOrder[0],
      );
      expect(timeoutSpy.mock.invocationCallOrder[0]).toBeLessThan(
        write.mock.invocationCallOrder[1],
      );
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("doesn't yield after an empty or a short chunk", async () => {
    const timeoutSpy = jest.spyOn(globalThis, "setTimeout");
    try {
      await backfillNoteContentText(makeDb([[]]).database);
      await backfillNoteContentText(makeDb([makeNotes(3, "short")]).database);

      expect(timeoutSpy).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("returns what it filled before a later chunk fails", async () => {
    const fullChunk = makeNotes(BACKFILL_CHUNK_SIZE, "ok");
    const failingChunk = makeNotes(2, "fail");
    const { database, unsafeExecute } = makeDb([fullChunk, failingChunk]);
    unsafeExecute.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("locked"));

    await expect(backfillNoteContentText(database)).resolves.toBe(BACKFILL_CHUNK_SIZE);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/^\[Backfill\]/);
  });
});
