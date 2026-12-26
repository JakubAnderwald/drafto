import React from "react";
import { useEditorBridge } from "@10play/tentap-editor";
import {
  DEBOUNCE_MS,
  IMAGE_RENDER_STATUS_SCRIPT,
  contentToTiptap,
  sameStoredContent,
  serializeEditorContent,
  toAttachmentUrl,
  toLocalAttachmentSrc,
  type TipTapDoc,
  type TipTapNode,
} from "@drafto/shared";

import { render, fireEvent, act, setMacLanguages } from "../../helpers/test-utils";
import { jsonbReordered } from "../../helpers/jsonb";
import { findSearchJS, findStepJS } from "@/components/editor/find-engine";
import { NoteEditorPanel } from "@/components/notes/note-editor-panel";
import { useNote } from "@/hooks/use-note";
import type { Attachment, Note } from "@/db";

// Integration coverage for issue #654: opening a note on macOS must not write
// it (WatermelonDB bumps updated_at on every update, which re-sorts the list
// and syncs a phantom "modification" to every device), while real edits keep
// saving. The tentap WebView is replaced by a fake that mirrors the bridge
// contract the panel relies on: setContent() makes the web editor normalise the
// document the way ProseMirror does and post a content-update echo, which
// reaches React Native before the reply to any getJSON() sent after it (one
// FIFO postMessage channel). WatermelonDB's writer is modelled as a FIFO queue
// that another writer (a sync) can hold.

type FakeRecord = {
  id: string;
  title: string;
  content: string | null;
  createdAt: Date;
  updatedAt: Date;
  update: jest.Mock<Promise<void>, [(record: FakeRecord) => void]>;
};

const mockRecords = new Map<string, FakeRecord>();
const mockWriteQueue: { tail: Promise<unknown> } = { tail: Promise.resolve() };
const mockAttachmentPicker: { onAttachmentReady?: (attachment: Attachment) => void } = {};

jest.mock("@/db", () => ({
  database: {
    get: () => ({
      find: async (id: string) => {
        const record = mockRecords.get(id);
        if (!record) throw new Error(`no record ${id}`);
        return record;
      },
    }),
    write: (work: () => Promise<void>) => {
      const run = mockWriteQueue.tail.then(work);
      mockWriteQueue.tail = run.catch(() => undefined);
      return run;
    },
  },
  Note: class {},
}));

jest.mock("@/hooks/use-note", () => ({ useNote: jest.fn() }));

const mockAttachmentSizes: { current: { filePath: string; fileSize: number; mimeType: string }[] } =
  { current: [] };
const mockUseNoteAttachmentSizes = jest.fn(
  (_noteId: string | undefined) => mockAttachmentSizes.current,
);
jest.mock("@/hooks/use-note-attachment-sizes", () => ({
  useNoteAttachmentSizes: (noteId: string | undefined) => mockUseNoteAttachmentSizes(noteId),
}));

const mockGetSignedUrl = jest.fn(async (filePath: string) => `https://signed.example/${filePath}`);
const mockResolveAttachmentSrc = jest.fn(
  async (filePath: string, _kind?: string): Promise<string> => `https://signed.example/${filePath}`,
);
const mockLocalAttachmentSrcFor = jest.fn(
  async (attachment: { filePath: string }) => `attachment://${attachment.filePath}`,
);
jest.mock("@/lib/data", () => ({
  getSignedUrl: (filePath: string) => mockGetSignedUrl(filePath),
  resolveAttachmentSrc: (filePath: string, kind: string) =>
    mockResolveAttachmentSrc(filePath, kind),
  localAttachmentSrcFor: (attachment: { filePath: string }) =>
    mockLocalAttachmentSrcFor(attachment),
}));

jest.mock("@/components/editor/note-editor", () => ({ NoteEditor: () => null }));

// The image render status probes exist only in E2E builds; this suite checks them.
jest.mock("@/lib/e2e-probes", () => ({ areE2EProbesEnabled: () => true }));

jest.mock("@/components/editor/attachment-picker", () => ({
  AttachmentPicker: (props: { onAttachmentReady?: (attachment: Attachment) => void }) => {
    mockAttachmentPicker.onAttachmentReady = props.onAttachmentReady;
    return null;
  },
}));

const mockedUseNote = jest.mocked(useNote);
const mockedUseEditorBridge = jest.mocked(useEditorBridge);

/** Another writer (e.g. a sync) holds WatermelonDB's write queue until released. */
function holdWriteQueue(): () => void {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockWriteQueue.tail = mockWriteQueue.tail.then(() => held);
  return release;
}

// --- Fake tentap WebView ------------------------------------------------------

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const EMPTY_EDITOR_DOC: TipTapDoc = { type: "doc", content: [{ type: "paragraph" }] };

// ProseMirror keeps a node's marks sorted by schema rank, whatever order they
// were given in, and merges adjacent text nodes that carry the same marks, so
// the editor's read-back can differ from what was set.
const MARK_RANK = ["bold", "italic", "underline", "strike", "code", "link"];

function mergeAdjacentText(nodes: TipTapNode[]): TipTapNode[] {
  const merged: TipTapNode[] = [];
  for (const node of nodes) {
    const previous = merged[merged.length - 1];
    if (
      previous?.type === "text" &&
      node.type === "text" &&
      JSON.stringify(previous.marks ?? []) === JSON.stringify(node.marks ?? [])
    ) {
      merged[merged.length - 1] = { ...previous, text: `${previous.text}${node.text}` };
    } else {
      merged.push(node);
    }
  }
  return merged;
}

function normaliseNode(node: TipTapNode): TipTapNode {
  const next: TipTapNode = { ...node };
  if (next.marks) {
    next.marks = [...next.marks].sort(
      (a, b) => MARK_RANK.indexOf(a.type) - MARK_RANK.indexOf(b.type),
    );
  }
  if (next.content) next.content = mergeAdjacentText(next.content.map(normaliseNode));
  return next;
}

/** What the web editor holds after setContent(content) — the shape getJSON returns. */
function webEditorParse(content: unknown): TipTapDoc {
  if (typeof content === "string") {
    const paragraphs = [...content.matchAll(/<p>(.*?)<\/p>/g)].map(([, inner]) =>
      inner === "<br>"
        ? { type: "paragraph" }
        : { type: "paragraph", content: [{ type: "text", text: inner }] },
    );
    return paragraphs.length > 0 ? { type: "doc", content: paragraphs } : clone(EMPTY_EDITOR_DOC);
  }
  const doc = clone(content as TipTapDoc);
  // A doc must hold at least one block; ProseMirror fills an empty one.
  if (doc.content.length === 0) return clone(EMPTY_EDITOR_DOC);
  return { ...doc, content: doc.content.map(normaliseNode) };
}

function createFakeWebEditor() {
  let doc = clone(EMPTY_EDITOR_DOC);
  let onChange: (() => void) | undefined;
  let getJSONImpl: () => Promise<object> = async () => clone(doc);

  const emitChange = () => onChange?.();
  const bridge = {
    getEditorState: () => ({ isReady: true }),
    _subscribeToEditorStateUpdate: () => () => {},
    webviewRef: { current: { injectJavaScript: jest.fn() } },
    injectCSS: jest.fn(),
    setContent: jest.fn((content: unknown) => {
      doc = webEditorParse(content);
      // The web editor answers setContent with a content-update. It is posted
      // before the reply to any later getJSON, so it is delivered first. A
      // native promise keeps that order (jest's fake timers would defer a
      // queueMicrotask until the clock is advanced).
      void Promise.resolve().then(emitChange);
    }),
    getJSON: jest.fn(() => getJSONImpl()),
  };

  mockedUseEditorBridge.mockImplementation((options) => {
    onChange = options?.onChange;
    return bridge as unknown as ReturnType<typeof useEditorBridge>;
  });

  const overrideNextGetJSON = (impl: () => Promise<object>) => {
    const original = getJSONImpl;
    getJSONImpl = () => {
      getJSONImpl = original;
      return impl();
    };
  };

  return {
    bridge,
    /** A content-update from the WebView with no user edit (e.g. a late load echo). */
    emitChange,
    /** The user edits the document in the WebView, which then posts a content-update. */
    userEdit(next: TipTapDoc) {
      doc = clone(next);
      emitChange();
    },
    currentDoc: () => clone(doc),
    failNextGetJSON: () =>
      overrideNextGetJSON(async () => {
        throw new Error("bridge unavailable");
      }),
    /** tentap's getJSON never rejects; a lost reply leaves it pending forever. */
    hangNextGetJSON: () => overrideNextGetJSON(() => new Promise<object>(() => {})),
    /** The next read-back answers with something that is not a TipTap doc. */
    malformNextGetJSON: () => overrideNextGetJSON(async () => ({ type: "doc" })),
  };
}

// --- Fixtures -----------------------------------------------------------------

function createRecord(id: string, title: string, content: string | null): FakeRecord {
  const record: FakeRecord = {
    id,
    title,
    content,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    update: jest.fn(async (builder: (r: FakeRecord) => void) => {
      builder(record);
      record.updatedAt = new Date();
    }),
  };
  mockRecords.set(id, record);
  return record;
}

// Web-authored BlockNote content: block ids and default props mean the stored
// bytes never equal what the desktop editor re-serialises the same note to,
// and the mark order (italic before bold) is one ProseMirror re-sorts on load.
function webAuthoredContent(text: string): string {
  return JSON.stringify([
    {
      id: "block-1",
      type: "heading",
      props: { level: 2, textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: "Welcome to Drafto", styles: {} }],
      children: [],
    },
    {
      id: "block-2",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text, styles: { italic: true, bold: true } }],
      children: [],
    },
  ]);
}

// Web-authored content with one sentence stored as two runs of the same styles,
// which the web editor merges into one text node on load — a difference in the
// data itself, not just in key order, that only the editor's read-back knows.
function webAuthoredSplitRuns(): string {
  return JSON.stringify([
    {
      id: "block-1",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [
        { type: "text", text: "Hello, ", styles: { italic: true, bold: true } },
        { type: "text", text: "world", styles: { bold: true, italic: true } },
      ],
      children: [],
    },
  ]);
}

function withParagraph(doc: TipTapDoc, text: string): TipTapDoc {
  return {
    ...doc,
    content: [...doc.content, { type: "paragraph", content: [{ type: "text", text }] }],
  };
}

async function flushAsync(ms = 0) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

function renderPanel(noteId: string | undefined) {
  mockedUseNote.mockImplementation((id) => ({
    note: id ? ((mockRecords.get(id) ?? null) as unknown as Note | null) : null,
    loading: false,
    error: null,
  }));
  return render(<NoteEditorPanel noteId={noteId} />);
}

const writes = (record: FakeRecord) => record.update.mock.calls.length;

// --- Tests --------------------------------------------------------------------

describe("NoteEditorPanel — no writes from merely opening a note (#654)", () => {
  let web: ReturnType<typeof createFakeWebEditor>;

  beforeEach(() => {
    jest.useFakeTimers();
    mockRecords.clear();
    mockWriteQueue.tail = Promise.resolve();
    mockAttachmentPicker.onAttachmentReady = undefined;
    web = createFakeWebEditor();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("drops the load's own content-update at the still-closed gate", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));

    renderPanel("a");
    await flushAsync(DEBOUNCE_MS * 2);

    expect(web.bridge.setContent).toHaveBeenCalledTimes(1);
    // Only the baseline read-back ran: the echo arrived before the gate opened,
    // so it never reached the save path (which would have called getJSON again).
    expect(web.bridge.getJSON).toHaveBeenCalledTimes(1);
    expect(writes(note)).toBe(0);
  });

  it("does not write a web-authored note when a late load echo arrives after the gate opened", async () => {
    const note = createRecord("a", "Welcome", webAuthoredSplitRuns());
    const asSet = contentToTiptap(JSON.parse(note.content!));

    renderPanel("a");
    await flushAsync();
    // Preconditions: neither the stored content nor the converter's own
    // serialisation of the doc that was set holds the same data as the editor's
    // read-back, so only the baseline read back from the editor works.
    const readBack = serializeEditorContent(web.currentDoc());
    expect(sameStoredContent(readBack, note.content)).toBe(false);
    expect(sameStoredContent(readBack, serializeEditorContent(asSet))).toBe(false);

    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
    expect(note.content).toBe(webAuthoredSplitRuns());
  });

  it("shows no 'Saved' badge for a skipped save, and shows it once an edit is written", async () => {
    const note = createRecord("a", "Welcome", webAuthoredSplitRuns());
    const { queryByText } = renderPanel("a");
    await flushAsync();

    web.emitChange(); // the late load echo: a save that writes nothing
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(0);
    expect(queryByText("Saved")).toBeNull();

    web.userEdit(withParagraph(web.currentDoc(), "typed by the user"));
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(1);
    expect(queryByText("Saved")).not.toBeNull();
  });

  it("does not write an empty TipTap doc, a legacy plain-text note or an empty note when opened", async () => {
    const tiptapEmpty = createRecord(
      "tiptap",
      "TipTap",
      JSON.stringify({ type: "doc", content: [] }),
    );
    const plain = createRecord("plain", "Plain", "first line\nsecond line");
    const empty = createRecord("empty", "Empty", "[]");

    const { rerender } = renderPanel("tiptap");
    for (const id of ["tiptap", "plain", "empty"]) {
      rerender(<NoteEditorPanel noteId={id} />);
      await flushAsync();
      web.emitChange();
      await flushAsync(DEBOUNCE_MS * 2);
    }

    expect(writes(tiptapEmpty)).toBe(0);
    expect(writes(plain)).toBe(0);
    expect(writes(empty)).toBe(0);
  });

  it("PrimeTestLab 11035 E2E sets an empty TipTap doc as one empty paragraph", async () => {
    // A doc with no blocks left the editor's selection at 0, where no toolbar
    // command applies, so every button read as disabled.
    createRecord("tiptap", "TipTap", JSON.stringify({ type: "doc", content: [] }));

    renderPanel("tiptap");
    await flushAsync();

    expect(web.bridge.setContent).toHaveBeenCalledWith({
      type: "doc",
      content: [{ type: "paragraph" }],
    });
  });

  it("still saves a genuine edit after the debounce, with the edited content", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);

    const edited = withParagraph(web.currentDoc(), "typed by the user");
    web.userEdit(edited);
    await flushAsync(DEBOUNCE_MS - 1);
    expect(writes(note)).toBe(0); // still debouncing

    await flushAsync(1);
    expect(writes(note)).toBe(1);
    expect(note.content).toBe(serializeEditorContent(edited));
  });

  it("switching notes without editing writes neither note", async () => {
    const a = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const b = createRecord("b", "Meeting notes", webAuthoredContent("Agenda"));

    const { rerender } = renderPanel("a");
    await flushAsync();
    web.emitChange(); // A's late echo is pending in the debounce...
    await flushAsync();

    rerender(<NoteEditorPanel noteId="b" />); // ...and is flushed by the switch
    await flushAsync();
    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(a)).toBe(0);
    expect(writes(b)).toBe(0);
  });

  it("an edit reverted before the debounce fires writes nothing", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    const original = web.currentDoc();
    web.userEdit(withParagraph(original, "oops"));
    await flushAsync(DEBOUNCE_MS / 2);
    web.userEdit(original);
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
  });

  it("reverting after an edit has saved is a real change and writes again", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    const original = web.currentDoc();
    web.userEdit(withParagraph(original, "added"));
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(1);

    web.userEdit(original);
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(2);
    expect(note.content).toBe(serializeEditorContent(original));
  });

  it("a revert is not mistaken for a no-op while the edit's write is still queued", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    const original = web.currentDoc();

    const release = holdWriteQueue(); // e.g. a sync applying remote changes
    web.userEdit(withParagraph(original, "typed"));
    await flushAsync(DEBOUNCE_MS); // the edit's save runs; its write waits in the queue
    web.userEdit(original);
    await flushAsync(DEBOUNCE_MS); // the revert's save runs before that write commits

    await act(async () => {
      release();
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(note.content).toBe(serializeEditorContent(original));
  });

  it("a revert flushed by a note switch while the edit's write is queued still persists", async () => {
    const a = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const b = createRecord("b", "Meeting notes", webAuthoredContent("Agenda"));
    const { rerender } = renderPanel("a");
    await flushAsync();
    const original = web.currentDoc();

    const release = holdWriteQueue();
    web.userEdit(withParagraph(original, "typed"));
    await flushAsync(DEBOUNCE_MS);
    web.userEdit(original);
    await flushAsync(); // the revert's save is pending in the debounce...
    rerender(<NoteEditorPanel noteId="b" />); // ...and the switch flushes it at once

    await act(async () => {
      release();
      await jest.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
    });

    expect(a.content).toBe(serializeEditorContent(original));
    expect(writes(b)).toBe(0);
  });

  it("a title change still saves", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    fireEvent.changeText(getByPlaceholderText("Untitled"), "Renamed");
    await flushAsync(DEBOUNCE_MS);

    expect(writes(note)).toBe(1);
    expect(note.title).toBe("Renamed");
    expect(note.content).toBe(webAuthoredContent("Hello"));
  });

  it("shows an untitled note with an empty title field, and writes nothing until it gets one", async () => {
    const note = createRecord("a", "Untitled", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync(DEBOUNCE_MS * 2);

    expect(getByPlaceholderText("Untitled").props.value).toBe("");
    fireEvent.changeText(getByPlaceholderText("Untitled"), "");
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(0);
    expect(note.title).toBe("Untitled");
  });

  it("stores a cleared title as the default one, so the note is untitled everywhere", async () => {
    const note = createRecord("a", "Groceries", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    fireEvent.changeText(getByPlaceholderText("Untitled"), "");
    await flushAsync(DEBOUNCE_MS * 2);

    expect(note.title).toBe("Untitled");
    expect(writes(note)).toBe(1);
  });

  it("a title change event carrying the unchanged title writes nothing", async () => {
    const note = createRecord("a", "Medyczne", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    fireEvent.changeText(getByPlaceholderText("Untitled"), "Medyczne");
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
  });

  it("a title edited and changed back before the debounce fires writes nothing", async () => {
    const note = createRecord("a", "Medyczne", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    fireEvent.changeText(getByPlaceholderText("Untitled"), "Medyczne!");
    await flushAsync(DEBOUNCE_MS / 2);
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Medyczne");
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
  });

  it("a title changed back while the rename's write is still queued keeps the original", async () => {
    const note = createRecord("a", "Alpha", webAuthoredContent("Hello"));
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    const release = holdWriteQueue(); // e.g. a sync applying remote changes
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Beta");
    await flushAsync(DEBOUNCE_MS); // the rename's save runs; its write waits in the queue
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Alpha");
    await flushAsync(DEBOUNCE_MS); // the change back is compared once that write lands

    await act(async () => {
      release();
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(note.title).toBe("Alpha");
  });

  it("a pending edit flushed by a rapid switch lands only on its own note", async () => {
    const a = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const b = createRecord("b", "Meeting notes", webAuthoredContent("Agenda"));
    const { rerender } = renderPanel("a");
    await flushAsync();

    const editedA = withParagraph(web.currentDoc(), "only for A");
    web.userEdit(editedA);
    await flushAsync(); // getJSON resolved; the save is queued in the debounce

    rerender(<NoteEditorPanel noteId="b" />);
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(a)).toBe(1);
    expect(a.content).toBe(serializeEditorContent(editedA));
    expect(writes(b)).toBe(0);
    expect(b.content).toBe(webAuthoredContent("Agenda"));
  });

  it("re-seeds the baseline when a note is reopened after it changed via sync", async () => {
    const a = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    createRecord("b", "Meeting notes", webAuthoredContent("Agenda"));
    const { rerender } = renderPanel("a");
    await flushAsync();
    const firstLoad = web.currentDoc();

    rerender(<NoteEditorPanel noteId="b" />);
    await flushAsync();
    a.content = webAuthoredContent("Changed on another device");
    rerender(<NoteEditorPanel noteId="a" />);
    await flushAsync();
    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(a)).toBe(0);

    // Typing the first visit's text back in is a real edit of the synced note.
    web.userEdit(firstLoad);
    await flushAsync(DEBOUNCE_MS);
    expect(writes(a)).toBe(1);
    expect(a.content).toBe(serializeEditorContent(firstLoad));
  });

  it("a baseline stops counting once a sync changes the open note's stored row", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    const original = web.currentDoc();
    const withMilk = withParagraph(original, "buy milk");

    // The phone adds a line; sync pulls it in while desktop still shows the old body.
    note.content = serializeEditorContent(withMilk);

    web.userEdit(withMilk); // desktop types the same line: already stored, no write
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(0);

    web.userEdit(original); // ...then deletes it: a real change against the synced row
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(1);
    expect(note.content).toBe(serializeEditorContent(original));
  });

  it("an edit that saved and came back from a sync pull is not written again", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    web.userEdit(withParagraph(web.currentDoc(), "typed"));
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(1);

    // The push stamps updated_at on the server, so the next pull hands the same
    // content back — re-serialised from jsonb, with its object keys reordered.
    const pulled = jsonbReordered(note.content!);
    expect(pulled).not.toBe(note.content); // precondition: the bytes really differ
    note.content = pulled;

    web.emitChange(); // a content-update with no edit
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(1);
  });

  it("a sync pull that only re-serialises the loaded content keeps the baseline", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    note.content = jsonbReordered(note.content!);
    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
  });

  it("does not write a web-authored note when the read-back timed out and a late echo arrives", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const asSet = contentToTiptap(JSON.parse(note.content!));
    web.hangNextGetJSON();
    renderPanel("a");
    await flushAsync(5000); // past the panel's baseline-read timeout: gate open, no read-back

    // Precondition: the editor holds the doc with its marks re-sorted, so its
    // serialisation is not byte-identical to the converter's own.
    const readBack = serializeEditorContent(web.currentDoc());
    expect(readBack).not.toBe(serializeEditorContent(asSet));
    expect(sameStoredContent(readBack, serializeEditorContent(asSet))).toBe(true);

    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(0);
  });

  it("does not write an empty note when the read-back timed out and a late echo arrives", async () => {
    const note = createRecord("a", "Untitled", null);
    web.hangNextGetJSON();
    renderPanel("a");
    await flushAsync(5000);

    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(0);
  });

  it("reverting a saved edit still writes when the read-back timed out", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    web.hangNextGetJSON();
    renderPanel("a");
    await flushAsync(5000);
    const original = web.currentDoc();

    web.userEdit(withParagraph(original, "added"));
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(1);

    // The row now holds the edit, so the load-time baseline no longer applies.
    web.userEdit(original);
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(2);
    expect(note.content).toBe(serializeEditorContent(original));
  });

  it("still opens the note and saves edits when the baseline read fails", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    web.failNextGetJSON();
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    // The gate opened (title edits are gated on it too) despite the failed read.
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Renamed");
    const edited = withParagraph(web.currentDoc(), "after a failed read");
    web.userEdit(edited);
    await flushAsync(DEBOUNCE_MS);

    expect(note.title).toBe("Renamed");
    expect(note.content).toBe(serializeEditorContent(edited));
  });

  it("does not write a desktop-authored note when the baseline read fails", async () => {
    // Desktop-authored: the stored bytes already are the editor's serialisation.
    createRecord("seed", "Seed", webAuthoredContent("Hello"));
    const { rerender } = renderPanel("seed");
    await flushAsync();
    const stored = serializeEditorContent(web.currentDoc());
    const note = createRecord("a", "Desktop note", stored);

    web.failNextGetJSON();
    rerender(<NoteEditorPanel noteId="a" />);
    await flushAsync();
    web.emitChange(); // late load echo after a failed read-back; it equals the stored bytes
    await flushAsync(DEBOUNCE_MS * 2);

    expect(writes(note)).toBe(0);
  });

  it("does not let a previous visit's baseline mask an edit when the reopen's read fails", async () => {
    const a = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    createRecord("b", "Meeting notes", webAuthoredContent("Agenda"));
    const { rerender } = renderPanel("a");
    await flushAsync();
    const firstLoad = web.currentDoc();

    rerender(<NoteEditorPanel noteId="b" />);
    await flushAsync();
    a.content = webAuthoredContent("Changed on another device");
    web.failNextGetJSON();
    rerender(<NoteEditorPanel noteId="a" />);
    await flushAsync();

    web.userEdit(firstLoad); // equals the first visit's baseline, but the row has moved on
    await flushAsync(DEBOUNCE_MS);
    expect(writes(a)).toBe(1);
    expect(a.content).toBe(serializeEditorContent(firstLoad));
  });

  it("opens the gate after a bounded wait when the WebView never answers the read", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    web.hangNextGetJSON();
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync(DEBOUNCE_MS);

    // Still gated while the read is outstanding: edits are not saved yet.
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Too early");
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(0);

    await flushAsync(5000); // past the panel's baseline-read timeout
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Renamed");
    const edited = withParagraph(web.currentDoc(), "after the timeout");
    web.userEdit(edited);
    await flushAsync(DEBOUNCE_MS);

    expect(note.title).toBe("Renamed");
    expect(note.content).toBe(serializeEditorContent(edited));
  });

  it("opens the note when the read-back cannot be serialised", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    web.malformNextGetJSON();
    const { getByPlaceholderText } = renderPanel("a");
    await flushAsync();

    expect(warn).toHaveBeenCalledWith(
      "[note-editor] baseline serialisation failed",
      expect.any(Error),
    );
    // Not routed into the load-failure path: the gate opened and edits save.
    fireEvent.changeText(getByPlaceholderText("Untitled"), "Renamed");
    await flushAsync(DEBOUNCE_MS);
    expect(note.title).toBe("Renamed");
    warn.mockRestore();
  });

  it("an inserted attachment persists once, and removing it again is a real change", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    const original = web.currentDoc();

    await act(async () => {
      mockAttachmentPicker.onAttachmentReady?.({
        filePath: "user-1/a/report.pdf",
        fileName: "report.pdf",
        mimeType: "application/pdf",
      } as Attachment);
      await jest.advanceTimersByTimeAsync(0);
    });
    // The setContent echo of the insertion must not add a second write.
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(1);
    expect(note.content).toContain(toAttachmentUrl("user-1/a/report.pdf"));

    web.userEdit(original);
    await flushAsync(DEBOUNCE_MS);
    expect(writes(note)).toBe(2);
    expect(note.content).toBe(serializeEditorContent(original));
  });

  it("removing an attachment whose insert is still queued is not mistaken for a no-op", async () => {
    const note = createRecord("a", "Welcome", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    const original = web.currentDoc();

    const release = holdWriteQueue();
    await act(async () => {
      mockAttachmentPicker.onAttachmentReady?.({
        filePath: "user-1/a/report.pdf",
        fileName: "report.pdf",
        mimeType: "application/pdf",
      } as Attachment);
      await jest.advanceTimersByTimeAsync(0);
    });
    web.userEdit(original); // removed again before the insert's write commits
    await flushAsync(DEBOUNCE_MS);

    await act(async () => {
      release();
      await jest.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
    });

    expect(note.content).toBe(serializeEditorContent(original));
  });
});

// Find in note: the search is debounced, so a step (Return, ›, Cmd+G) that
// arrives while the debounce still holds the new query back must run that
// search instead of stepping through the previous query's matches.
describe("NoteEditorPanel — find in note", () => {
  let web: ReturnType<typeof createFakeWebEditor>;

  beforeEach(() => {
    jest.useFakeTimers();
    mockRecords.clear();
    mockWriteQueue.tail = Promise.resolve();
    web = createFakeWebEditor();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function openFind() {
    createRecord("a", "Welcome", webAuthoredContent("Hello"));
    const utils = renderPanel("a");
    await flushAsync(DEBOUNCE_MS * 2);
    utils.rerender(<NoteEditorPanel noteId="a" findSignal={{ command: "open", nonce: 1 }} />);
    await flushAsync();
    const injected = web.bridge.webviewRef.current.injectJavaScript;
    injected.mockClear();
    return { input: utils.getByPlaceholderText("Find in note"), injected };
  }

  const scripts = (mock: jest.Mock) => mock.mock.calls.map(([js]) => js as string);

  it("runs the search the debounce is holding instead of stepping the old query", async () => {
    const { input, injected } = await openFind();

    fireEvent.changeText(input, "Hello");
    fireEvent(input, "submitEditing", { nativeEvent: { text: "Hello" } });
    expect(scripts(injected)).toEqual([findSearchJS("Hello")]);

    await flushAsync(1000);
    expect(scripts(injected)).toEqual([findSearchJS("Hello")]); // not searched twice
  });

  it("steps once the debounced search has run", async () => {
    const { input, injected } = await openFind();

    fireEvent.changeText(input, "Hello");
    await flushAsync(1000);
    fireEvent(input, "submitEditing", { nativeEvent: { text: "Hello" } });

    expect(scripts(injected)).toEqual([findSearchJS("Hello"), findStepJS("next")]);
  });
});

describe("NoteEditorPanel — offline attachment images (ADR-0086)", () => {
  const FILE_PATH = "user-1/a/photo.jpg";
  const LOCAL_SRC = toLocalAttachmentSrc(
    "file:///Users/j/Library/Containers/eu.drafto.desktop/Data/Documents/attachment-cache/user-1/a/photo.jpg",
    FILE_PATH,
  );
  let web: ReturnType<typeof createFakeWebEditor>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockRecords.clear();
    mockWriteQueue.tail = Promise.resolve();
    mockAttachmentPicker.onAttachmentReady = undefined;
    web = createFakeWebEditor();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const imageNoteContent = () =>
    serializeEditorContent({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Trip" }] },
        { type: "image", attrs: { src: toAttachmentUrl(FILE_PATH), alt: "photo.jpg" } },
      ],
    });

  it("gives the editor a file:// base URL so cached images can load", () => {
    createRecord("a", "Trip", null);
    renderPanel("a");
    const options = mockedUseEditorBridge.mock.calls[0][0] as { webviewBaseURL?: string };
    expect(options.webviewBaseURL).toBe("file:///mock/documents/");
  });

  it("opens a note with a cached image from the cache, and opening it writes nothing", async () => {
    mockResolveAttachmentSrc.mockResolvedValue(LOCAL_SRC);
    const note = createRecord("a", "Trip", imageNoteContent());
    renderPanel("a");
    await flushAsync();

    expect(mockResolveAttachmentSrc).toHaveBeenCalledWith(FILE_PATH, "image");
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
    expect(web.currentDoc().content[1].attrs?.src).toBe(LOCAL_SRC);
    web.emitChange();
    await flushAsync(DEBOUNCE_MS * 2);
    expect(writes(note)).toBe(0);
  });

  it("keeps a cached image's local src when a link in the same note never resolves", async () => {
    const LINK_PATH = "user-1/a/report.pdf";
    mockResolveAttachmentSrc.mockImplementation((_filePath: string, kind?: string) =>
      kind === "link" ? new Promise<string>(() => undefined) : Promise.resolve(LOCAL_SRC),
    );
    createRecord(
      "a",
      "Trip",
      serializeEditorContent({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "report",
                marks: [{ type: "link", attrs: { href: toAttachmentUrl(LINK_PATH) } }],
              },
            ],
          },
          { type: "image", attrs: { src: toAttachmentUrl(FILE_PATH), alt: "photo.jpg" } },
        ],
      }),
    );
    renderPanel("a");
    await flushAsync();
    expect(web.bridge.setContent).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "doc" }),
    );

    // Each reference has its own 8 s bound: the hung link alone stays unresolved.
    await flushAsync(8000);
    const shown = web.currentDoc();
    expect(shown.content[1].attrs?.src).toBe(LOCAL_SRC);
    expect(JSON.stringify(shown.content[0])).toContain(toAttachmentUrl(LINK_PATH));
  });

  it("inserts an image attached offline with its local src, and stores attachment://", async () => {
    mockLocalAttachmentSrcFor.mockResolvedValue(LOCAL_SRC);
    mockGetSignedUrl.mockRejectedValue(new Error("offline"));
    const note = createRecord("a", "Trip", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    await act(async () => {
      mockAttachmentPicker.onAttachmentReady?.({
        filePath: FILE_PATH,
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        localUri:
          "file:///Users/j/Library/Containers/eu.drafto.desktop/Data/Documents/attachment-cache/user-1/a/photo.jpg",
      } as Attachment);
      await jest.advanceTimersByTimeAsync(0);
    });
    await flushAsync(DEBOUNCE_MS * 2);

    const shown = web.currentDoc();
    expect(shown.content[shown.content.length - 1]).toEqual({
      type: "image",
      attrs: { src: LOCAL_SRC, alt: "photo.jpg" },
    });
    expect(writes(note)).toBe(1);
    expect(note.content).toContain(toAttachmentUrl(FILE_PATH));
    expect(note.content).not.toContain("file://");
    expect(note.content).not.toContain("#drafto-attachment=");
    expect(web.bridge.webviewRef.current.injectJavaScript).toHaveBeenCalledWith(
      IMAGE_RENDER_STATUS_SCRIPT,
    );
  });
});

// PrimeTestLab 11035 S-02 / S-04: the formatting toolbar's theme, file cards
// that show at once after an upload, and their size labels.
describe("NoteEditorPanel — PrimeTestLab 11035 toolbar and file cards", () => {
  const LINK_PATH = "user-1/a/report-1700000000000-0a1b2c3d.pdf";
  const SIGNED = `https://x.supabase.co/storage/v1/object/sign/attachments/${LINK_PATH}?token=t`;
  let web: ReturnType<typeof createFakeWebEditor>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockRecords.clear();
    mockWriteQueue.tail = Promise.resolve();
    mockAttachmentPicker.onAttachmentReady = undefined;
    mockAttachmentSizes.current = [];
    web = createFakeWebEditor();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("PrimeTestLab 11035 S-02 gives the toolbar a fixed row in the window's colours", () => {
    createRecord("a", "Report", null);
    renderPanel("a");
    const options = mockedUseEditorBridge.mock.calls[0][0] as {
      theme?: { toolbar?: { toolbarBody?: Record<string, unknown> } };
    };
    expect(options.theme?.toolbar?.toolbarBody).toEqual(
      expect.objectContaining({ flex: 0, height: 44 }),
    );
  });

  it("writes an empty note's placeholder in Polish on a Polish Mac", async () => {
    setMacLanguages("pl-PL");
    createRecord("a", "Report", null);
    renderPanel("a");
    await flushAsync();

    expect(web.bridge.injectCSS).toHaveBeenCalledWith(
      '.is-editor-empty:first-child::before { content: "Napisz coś…"; }',
      "placeholder-text",
    );
  });

  it("PrimeTestLab 11035 S-04 injects the open note's file sizes", async () => {
    mockAttachmentSizes.current = [
      { filePath: LINK_PATH, fileSize: 812 * 1024, mimeType: "application/pdf" },
    ];
    createRecord("a", "Report", null);
    renderPanel("a");
    await flushAsync();

    expect(mockUseNoteAttachmentSizes).toHaveBeenCalledWith("a");
    expect(web.bridge.injectCSS).toHaveBeenCalledWith(
      expect.stringContaining('[href*="-1700000000000-0a1b2c3d"]::after { content: "812 KB"; }'),
      "attachment-sizes",
    );
  });

  it("PrimeTestLab 11035 S-04 shows an uploaded file with its signed URL and stores a file block", async () => {
    mockResolveAttachmentSrc.mockResolvedValue(SIGNED);
    const note = createRecord("a", "Report", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();

    await act(async () => {
      mockAttachmentPicker.onAttachmentReady?.({
        filePath: LINK_PATH,
        fileName: "report.pdf",
        mimeType: "application/pdf",
        uploadStatus: "uploaded",
      } as Attachment);
      await jest.advanceTimersByTimeAsync(0);
    });
    await flushAsync(DEBOUNCE_MS * 2);

    expect(mockResolveAttachmentSrc).toHaveBeenCalledWith(LINK_PATH, "link");
    const shown = web.currentDoc();
    expect(JSON.stringify(shown.content[shown.content.length - 1])).toContain(SIGNED);
    const stored = JSON.parse(note.content ?? "[]") as { type: string; props?: unknown }[];
    expect(stored[stored.length - 1]).toEqual({
      type: "file",
      props: { url: toAttachmentUrl(LINK_PATH), name: "report.pdf" },
      children: [],
    });
    // The setContent echo of the insertion adds no second write.
    expect(writes(note)).toBe(1);
  });

  it("PrimeTestLab 11035 review: inserts a file after 1.5 s, not 8 s, when its signed URL stalls", async () => {
    const note = createRecord("a", "Report", webAuthoredContent("Hello"));
    renderPanel("a");
    await flushAsync();
    mockResolveAttachmentSrc.mockImplementation(() => new Promise<string>(() => {}));

    await act(async () => {
      mockAttachmentPicker.onAttachmentReady?.({
        filePath: LINK_PATH,
        fileName: "report.pdf",
        mimeType: "application/pdf",
        uploadStatus: "uploaded",
      } as Attachment);
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(JSON.stringify(web.currentDoc())).not.toContain("report.pdf");

    await flushAsync(500);
    const shown = web.currentDoc();
    expect(JSON.stringify(shown.content[shown.content.length - 1])).toContain(
      toAttachmentUrl(LINK_PATH),
    );
    await flushAsync(DEBOUNCE_MS * 2);
    const stored = JSON.parse(note.content ?? "[]") as { type: string; props?: unknown }[];
    expect(stored[stored.length - 1]).toEqual({
      type: "file",
      props: { url: toAttachmentUrl(LINK_PATH), name: "report.pdf" },
      children: [],
    });
  });
});
