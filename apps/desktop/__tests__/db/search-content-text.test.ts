/**
 * Native search must match a note's visible text, not the structural tokens of
 * its serialized BlockNote JSON (#488, ADR-0110). Runs real queries over an
 * in-memory LokiJS database built from the real schema, migrations and models,
 * including the one `useSearch` runs.
 *
 * Identical in apps/mobile/__tests__/db and apps/desktop/__tests__/db.
 */
import { Database, Q } from "@nozbe/watermelondb";
import type { Query } from "@nozbe/watermelondb";
import type { Clause } from "@nozbe/watermelondb/QueryDescription";
import LokiJSAdapter from "@nozbe/watermelondb/adapters/lokijs";
import { setGenerator } from "@nozbe/watermelondb/utils/common/randomId";
import { queryMatchesUntitled, type Locale } from "@drafto/shared";
import { nativeTranslator } from "@drafto/shared/i18n/native";

import { backfillNoteContentText } from "@/db/backfill-content-text";
import { contentTextFor } from "@/db/content-text";
import { migrations } from "@/db/migrations";
import { Attachment } from "@/db/models/attachment";
import { Note } from "@/db/models/note";
import { Notebook } from "@/db/models/notebook";
import { schema } from "@/db/schema";
import { SEARCH_RESULT_LIMIT, searchClauses } from "@/hooks/use-search";

// use-search (imported for its query) imports the app's SQLite database, which
// needs native JSI; this test builds its own LokiJS one instead.
jest.mock("@/db", () => ({}));

// create() draws a random id before the builder overrides it. Desktop's
// jest.setup.js mock of the native generator isn't callable through Babel's
// interop, so install a plain one here; every record below sets its own id.
let generatedIds = 0;
setGenerator(() => {
  generatedIds += 1;
  return `generated${generatedIds}`;
});

const USER_ID = "user-1";
const NOTEBOOK_ID = "nb-1";
const NOTEBOOK_NAME = "Work Journal";
const NOTE_A = "note-a";
const NOTE_B = "note-b";
const TEXT_A = "Meeting notes about the quarterly plan";
const TEXT_B = "This paragraph explains the default settings";

/** A one-paragraph BlockNote document, serialized as the editors store it. */
function blockNoteDoc(text: string): string {
  return JSON.stringify([
    {
      id: "block-1",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text, styles: {} }],
      children: [],
    },
  ]);
}

let dbCount = 0;

function makeDatabase(): Database {
  dbCount += 1;
  const adapter = new LokiJSAdapter({
    schema,
    migrations,
    dbName: `search-content-text-${dbCount}`,
    useWebWorker: false,
    // Jest has no IndexedDB, so the adapter falls back to an in-memory store.
    useIncrementalIndexedDB: true,
    // Loki's autosave timer would keep Jest from exiting.
    extraLokiOptions: { autosave: false },
  });
  return new Database({ adapter, modelClasses: [Notebook, Note, Attachment] });
}

interface NoteSeed {
  id: string;
  title: string;
  content: string | null;
  updatedAt: number;
}

/** Creates a note the way the editors write one: content_text set from content. */
async function createNote(db: Database, seed: NoteSeed): Promise<void> {
  await db.write(async () => {
    await db.get<Note>("notes").create((note) => {
      note._raw.id = seed.id;
      note.remoteId = seed.id;
      note.notebookId = NOTEBOOK_ID;
      note.userId = USER_ID;
      note.title = seed.title;
      note.content = seed.content;
      note.contentText = contentTextFor(seed.content);
      note.isTrashed = false;
      note.updatedAt = new Date(seed.updatedAt);
    });
  });
}

async function seed(db: Database): Promise<void> {
  await db.write(async () => {
    await db.get<Notebook>("notebooks").create((notebook) => {
      notebook._raw.id = NOTEBOOK_ID;
      notebook.remoteId = NOTEBOOK_ID;
      notebook.userId = USER_ID;
      notebook.name = NOTEBOOK_NAME;
    });
  });
  await createNote(db, {
    id: NOTE_A,
    title: "Planning",
    content: blockNoteDoc(TEXT_A),
    updatedAt: 1_000,
  });
  await createNote(db, {
    id: NOTE_B,
    title: "Settings",
    content: blockNoteDoc(TEXT_B),
    updatedAt: 2_000,
  });
}

/** Ids of the notes matching `clauses`, sorted. */
async function matching(db: Database, ...clauses: Clause[]): Promise<string[]> {
  const notes = await db
    .get<Note>("notes")
    .query(...clauses)
    .fetch();
  return notes.map((note) => note.id).sort();
}

/** The query `useSearch` runs for `term` in the given language. */
function searchQuery(db: Database, term: string, locale: Locale = "en"): Query<Note> {
  const withUntitled = queryMatchesUntitled(term, nativeTranslator(locale));
  return db.get<Note>("notes").query(...searchClauses(term, withUntitled));
}

/** Ids of the notes the `useSearch` query finds, in its result order. */
async function search(db: Database, term: string, locale?: Locale): Promise<string[]> {
  const notes = await searchQuery(db, term, locale).fetch();
  return notes.map((note) => note.id);
}

/** The slice of the Loki store the backfill's UPDATEs touch. */
interface LokiNotesRow {
  content_text: string | null;
}
interface LokiStore {
  getCollection(name: "notes"): {
    by(field: "id", id: string): LokiNotesRow;
    update(row: LokiNotesRow): void;
  };
}

/**
 * The backfill writes with SQL, which LokiJS can't run, so this replays each of
 * its `update notes set content_text = ? where id = ?` statements on the Loki
 * store. Returns a function that restores the adapter.
 */
function runBackfillSqlOnLoki(db: Database): () => void {
  const { adapter } = db;
  const unsafeExecute = adapter.unsafeExecute.bind(adapter);
  const spy = jest.spyOn(adapter, "unsafeExecute").mockImplementation((work) => {
    if (!("sqls" in work)) return unsafeExecute(work);
    return unsafeExecute({
      loki: (loki: LokiStore) => {
        const notes = loki.getCollection("notes");
        for (const [, [text, id]] of work.sqls) {
          const row = notes.by("id", String(id));
          row.content_text = typeof text === "string" ? text : null;
          notes.update(row);
        }
      },
    });
  });
  return () => spy.mockRestore();
}

/** Waits for `done`, letting LokiJS's queued work run in between. */
async function waitUntil(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(done()).toBe(true);
}

let db: Database;
let logSpy: jest.SpyInstance;

beforeEach(async () => {
  // Loki logs its set-up steps through console.log.
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  db = makeDatabase();
  await seed(db);
});

afterEach(() => {
  logSpy.mockRestore();
});

describe("notes.content_text search", () => {
  it("stores the visible text, without the BlockNote structure", async () => {
    const a = await db.get<Note>("notes").find(NOTE_A);
    const b = await db.get<Note>("notes").find(NOTE_B);

    expect(a.contentText).toBe(TEXT_A);
    expect(b.contentText).toBe(TEXT_B);
    expect(a._raw).toMatchObject({ content_text: TEXT_A });
  });

  it("matches a structural token only in the note whose text contains it", async () => {
    expect(await matching(db, Q.where("content_text", Q.like("%paragraph%")))).toEqual([NOTE_B]);
    expect(await matching(db, Q.where("content_text", Q.like("%default%")))).toEqual([NOTE_B]);
  });

  it("matches no note on a token that appears only in the structure", async () => {
    expect(await matching(db, Q.where("content_text", Q.like("%textColor%")))).toEqual([]);
    expect(await matching(db, Q.where("content_text", Q.like("%textAlignment%")))).toEqual([]);
  });

  it("matches a word of the visible text", async () => {
    expect(await matching(db, Q.where("content_text", Q.like("%quarterly%")))).toEqual([NOTE_A]);
  });

  it("would match every note against the raw content column (the bug)", async () => {
    expect(await matching(db, Q.where("content", Q.like("%paragraph%")))).toEqual([NOTE_A, NOTE_B]);
    expect(await matching(db, Q.where("content", Q.like("%textColor%")))).toEqual([NOTE_A, NOTE_B]);
  });

  describe("the useSearch query", () => {
    it("finds only the note whose text says 'paragraph'", async () => {
      expect(await search(db, "paragraph")).toEqual([NOTE_B]);
    });

    it("finds no note on a structure-only token", async () => {
      expect(await search(db, "textColor")).toEqual([]);
    });

    it("finds a note by its title", async () => {
      expect(await search(db, "Planning")).toEqual([NOTE_A]);
    });

    it("finds every note in a notebook by the notebook's name, newest first", async () => {
      expect(await search(db, NOTEBOOK_NAME)).toEqual([NOTE_B, NOTE_A]);
      expect(await search(db, "journal")).toEqual([NOTE_B, NOTE_A]);
    });

    it("returns at most SEARCH_RESULT_LIMIT notes", async () => {
      for (let i = 0; i < SEARCH_RESULT_LIMIT + 5; i += 1) {
        await createNote(db, {
          id: `bulk-${i}`,
          title: `Bulk ${i}`,
          content: blockNoteDoc("an extra paragraph"),
          updatedAt: 3_000 + i,
        });
      }

      const results = await search(db, "paragraph");

      expect(results).toHaveLength(SEARCH_RESULT_LIMIT);
      // Newest first: the last bulk note leads, and the oldest match (B) is cut.
      expect(results[0]).toBe(`bulk-${SEARCH_RESULT_LIMIT + 4}`);
      expect(results).not.toContain(NOTE_B);
    });
  });

  describe("a search for the title an untitled note is shown with", () => {
    beforeEach(async () => {
      const notes = [
        { id: "untitled", title: "Untitled", text: "milk" },
        { id: "blank", title: "", text: "eggs" },
        // Matches by its text as well: it must not be listed twice.
        { id: "untitled-bez", title: "Untitled", text: "kawa bez mleka" },
        { id: "titled-bez", title: "Ciasto bez cukru", text: "flour" },
        // Has a title of its own, so the word in its text doesn't make it untitled.
        { id: "mentions", title: "Ideas", text: "Untitled album" },
        { id: "longer", title: "Untitled draft", text: "chapter one" },
      ];
      for (const [index, { id, title, text }] of notes.entries()) {
        await createNote(db, {
          id,
          title,
          content: blockNoteDoc(text),
          updatedAt: 3_000 + index,
        });
      }
    });

    it("finds the untitled notes in Polish, whatever the letter case", async () => {
      const untitled = ["untitled-bez", "blank", "untitled"];

      expect(await search(db, "Bez tytułu", "pl")).toEqual(untitled);
      expect(await search(db, "BEZ TYTUŁU", "pl")).toEqual(untitled);
      expect(await search(db, "tytułu", "pl")).toEqual(untitled);
    });

    it("lists each note once, next to the ones that match by themselves", async () => {
      expect(await search(db, "bez", "pl")).toEqual([
        "titled-bez",
        "untitled-bez",
        "blank",
        "untitled",
      ]);
    });

    it("matches only stored titles and texts in English", async () => {
      expect(await search(db, "Bez tytułu")).toEqual([]);
      expect(await search(db, "bez")).toEqual(["titled-bez", "untitled-bez"]);
      expect(await search(db, "Untitled")).toEqual([
        "longer",
        "mentions",
        "untitled-bez",
        "untitled",
      ]);
    });
  });

  it("re-runs a search observed before the backfill, so it finds the filled note", async () => {
    // A note from before schema v4: content, but no content_text yet.
    await db.write(async () => {
      await db.get<Note>("notes").create((note) => {
        note._raw.id = "note-old";
        note.remoteId = "note-old";
        note.notebookId = NOTEBOOK_ID;
        note.userId = USER_ID;
        note.title = "Survey";
        note.content = blockNoteDoc("Zebra crossing count");
        note.contentText = null;
        note.isTrashed = false;
        note.updatedAt = new Date(500);
      });
    });
    const old = await db.get<Note>("notes").find("note-old");
    const rawBefore = { ...old._raw };

    const emissions: string[][] = [];
    const subscription = searchQuery(db, "zebra")
      .observe()
      .subscribe((notes) => emissions.push(notes.map((note) => note.id)));
    await waitUntil(() => emissions.length === 1);
    expect(emissions).toEqual([[]]);

    const restore = runBackfillSqlOnLoki(db);
    try {
      await expect(backfillNoteContentText(db)).resolves.toBe(1);
      await waitUntil(() => emissions.length === 2);
    } finally {
      restore();
      subscription.unsubscribe();
    }

    expect(emissions[1]).toEqual(["note-old"]);
    // Only content_text changed: updated_at, _status and _changed are as they were.
    expect(old._raw).toEqual({ ...rawBefore, content_text: "Zebra crossing count" });
  });

  it("keeps content_text null for a note with no content", async () => {
    await createNote(db, { id: "note-empty", title: "Empty", content: null, updatedAt: 3_000 });

    const note = await db.get<Note>("notes").find("note-empty");

    expect(note.contentText).toBeNull();
    expect(note._raw).toMatchObject({ content_text: null });
    expect(await matching(db, Q.where("content_text", null))).toEqual(["note-empty"]);
  });

  it("keeps content that isn't JSON searchable by its raw text", async () => {
    await createNote(db, {
      id: "note-raw",
      title: "Raw",
      content: "plain words",
      updatedAt: 3_000,
    });

    expect(await matching(db, Q.where("content_text", Q.like("%plain words%")))).toEqual([
      "note-raw",
    ]);
  });
});
