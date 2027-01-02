import { act, Suspense, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CONTENT_QUOTA_EXCEEDED_CODE,
  FILE_EMPTY_MESSAGE,
  FILE_TOO_LARGE_MESSAGE,
  STORAGE_QUOTA_EXCEEDED_CODE,
  createTranslator,
  englishTranslator,
} from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { LanguageProvider } from "@/components/i18n/language-provider";

type UploadFile = (file: File, blockId?: string) => Promise<string>;

// Mock BlockNote: the real editor needs a canvas, which jsdom lacks. Its dictionaries are real.
let editorOptions: { uploadFile?: UploadFile; dictionary?: { locale?: string } } | undefined;
vi.mock("@blocknote/react", () => ({
  useCreateBlockNote: (options: typeof editorOptions) => {
    editorOptions = options;
    return { document: [], getBlock: () => undefined };
  },
}));
vi.mock("@blocknote/mantine", () => ({
  BlockNoteView: () => <div data-testid="blocknote-editor" />,
}));
vi.mock("@blocknote/mantine/style.css", () => ({}));

vi.mock("@/components/editor/use-note-attachment-sizes", () => ({
  useNoteAttachmentSizes: () => ({ attachments: [], addAttachment: () => undefined }),
}));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: () => undefined }),
}));
vi.mock("@/hooks/use-note-sync", () => ({ useNoteSync: () => undefined }));
vi.mock("@/lib/handle-auth-error", () => ({ handleAuthError: () => false }));

const uploadToSignedUrl = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ storage: { from: () => ({ uploadToSignedUrl }) } }),
}));

const { NoteEditor } = await import("@/components/editor/note-editor");
const { NoteEditorPanel } = await import("@/components/notes/note-editor-panel");
const { ImportEvernoteDialog } = await import("@/components/import/import-evernote-dialog");
const { ImportTickTickDialog } = await import("@/components/import/import-ticktick-dialog");
const { ExportEvernoteDialog } = await import("@/components/export/export-evernote-dialog");
const { useAutoSave } = await import("@/hooks/use-auto-save");
const { parseTickTickCsv } = await import("@/lib/import/ticktick-parser");
const { ImportError, describeImportError } = await import("@/lib/import/import-error");

const MEGABYTE = 1024 * 1024;
const polish = createTranslator("pl", pl);

function Polish({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <LanguageProvider locale="pl" messages={pl} preference="pl">
      <Suspense fallback={null}>{children}</Suspense>
    </LanguageProvider>
  );
}

function answer(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(Response.json(body, { status }));
}

const mockFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  uploadToSignedUrl.mockReset().mockResolvedValue({ error: null });
  editorOptions = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("editor in Polish", () => {
  const png = () => new File(["x"], "a.png", { type: "image/png" });

  async function renderEditor() {
    // The first Polish editor suspends while its dictionary loads.
    await act(async () => {
      render(<NoteEditor noteId="note-1" />, { wrapper: Polish });
    });
    await screen.findByTestId("blocknote-editor");
  }

  async function upload(file: File, message: string) {
    await act(async () => {
      await expect(editorOptions?.uploadFile?.(file)).rejects.toThrow(message);
    });
    return screen.getByTestId("note-editor-upload-error");
  }

  it("gives BlockNote its Polish dictionary", async () => {
    await renderEditor();
    expect(editorOptions?.dictionary?.locale).toBe("pl");
  });

  it("passes BlockNote no dictionary in English", () => {
    render(<NoteEditor noteId="note-1" />);
    expect(editorOptions).not.toHaveProperty("dictionary");
  });

  it("translates an upload error and still throws it in English", async () => {
    await renderEditor();
    const alert = await upload(new File([], "empty.png"), FILE_EMPTY_MESSAGE);
    expect(alert).toHaveTextContent("Plik jest pusty");
    expect(screen.getByRole("button", { name: "Zamknij komunikat o błędzie" })).toHaveTextContent(
      "Zamknij",
    );
  });

  it("translates a known API error, and an unknown one as a failed upload", async () => {
    await renderEditor();
    mockFetch.mockImplementationOnce(() => answer({ error: FILE_TOO_LARGE_MESSAGE }, 413));
    expect(await upload(png(), FILE_TOO_LARGE_MESSAGE)).toHaveTextContent(
      /^Plik przekracza limit \d+ MB/,
    );
    mockFetch.mockImplementationOnce(() => answer({ error: "Failed to create upload URL" }, 500));
    expect(await upload(png(), "Failed to create upload URL")).toHaveTextContent(
      "Nie udało się przesłać pliku",
    );
  });

  it("translates the storage quota refusal", async () => {
    await renderEditor();
    mockFetch.mockImplementationOnce(() =>
      answer(
        {
          error: "quota",
          code: STORAGE_QUOTA_EXCEEDED_CODE,
          usedBytes: 49.5 * MEGABYTE,
          quotaBytes: 50 * MEGABYTE,
        },
        413,
      ),
    );
    expect(await upload(png(), "Storage full")).toHaveTextContent(
      "Brak miejsca na pliki: zajęte 49,5 MB z 50 MB.",
    );
  });

  it("translates the note panel", async () => {
    mockFetch.mockImplementation(() =>
      answer({
        id: "note-pl",
        title: "Untitled",
        content: null,
        is_trashed: true,
        created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        updated_at: new Date().toISOString(),
      }),
    );
    await act(async () => {
      render(<NoteEditorPanel noteId="note-pl" />, { wrapper: Polish });
    });

    expect(await screen.findByLabelText("Tytuł notatki")).toHaveAttribute(
      "placeholder",
      "Bez tytułu",
    );
    expect(screen.getByText("Utworzono 3 dni temu")).toBeInTheDocument();
    expect(screen.getByText("Zmieniono przed chwilą")).toBeInTheDocument();
    expect(screen.getByTestId("note-sync-banner")).toHaveTextContent(
      "Ta notatka została przeniesiona do kosza na innym urządzeniu.",
    );
    expect(screen.getByRole("button", { name: "Zamknij" })).toBeInTheDocument();
  });

  it("translates a missing note", async () => {
    mockFetch.mockImplementation(() => answer({ error: "Note not found" }, 404));
    await act(async () => {
      render(<NoteEditorPanel noteId="note-missing" />, { wrapper: Polish });
    });
    expect(await screen.findByText("Nie znaleziono notatki")).toBeInTheDocument();
  });

  it("translates the notes quota refusal of an autosave", async () => {
    mockFetch.mockImplementation(() =>
      answer(
        {
          error: "quota",
          code: CONTENT_QUOTA_EXCEEDED_CODE,
          usedBytes: 25 * MEGABYTE,
          quotaBytes: 25 * MEGABYTE,
        },
        413,
      ),
    );
    const { result } = renderHook(() => useAutoSave({ noteId: "note-1", debounceMs: 0 }), {
      wrapper: Polish,
    });
    act(() => result.current.debouncedSave({ content: [] }));
    await waitFor(() =>
      expect(result.current.saveError).toBe(
        "Brak miejsca na notatki: zajęte 25 MB z 25 MB. Aby je zwolnić, usuń niepotrzebne notatki i opróżnij kosz.",
      ),
    );
  });
});

describe("Evernote import in Polish", () => {
  const resource = (data: string, fileName: string) =>
    `<resource><data encoding="base64">${data}</data><mime>image/png</mime><resource-attributes><file-name>${fileName}</file-name></resource-attributes></resource>`;
  const note = (title: string, resources = "") =>
    `<note><title>${title}</title><content><![CDATA[<en-note>x</en-note>]]></content>${resources}</note>`;

  async function importFile(text: string) {
    const user = userEvent.setup();
    render(<ImportEvernoteDialog onClose={vi.fn()} onComplete={vi.fn()} />, { wrapper: Polish });
    const file = new File([text], "a.enex");
    // jsdom's File has no stream().
    file.stream = () => new Response(text).body as ReturnType<File["stream"]>;
    await user.upload(screen.getByTestId("file-input"), file);
    await user.click(screen.getByRole("button", { name: "Importuj" }));
  }

  /** Answers each import request, with `overrides` keyed by a part of the URL. */
  function serve(overrides: Record<string, () => Promise<Response>> = {}) {
    mockFetch.mockImplementation((input) => {
      const url = String(input);
      const override = Object.keys(overrides).find((part) => url.includes(part));
      if (override) return overrides[override]();
      if (url.endsWith("/note")) return answer({ notebookId: "nb-1", noteId: "note-1" });
      if (url.endsWith("/upload-url")) return answer({ token: "t", filePath: "u/n/f.png" });
      if (url.endsWith("/confirm")) return answer({ file_path: "u/n/f.png" });
      return answer({});
    });
  }

  it("translates the dialog", () => {
    render(<ImportEvernoteDialog onClose={vi.fn()} onComplete={vi.fn()} />, { wrapper: Polish });
    expect(screen.getByRole("heading", { name: "Import z Evernote" })).toBeInTheDocument();
    expect(screen.getByText("Nazwa notatnika")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Moje notatki z Evernote")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anuluj" })).toBeInTheDocument();
  });

  it("counts the imported notes in the right plural form", async () => {
    serve();
    await importFile(note("A") + note("B") + note("C"));
    expect(await screen.findByText("Gotowe: zaimportowano 3 notatki")).toBeInTheDocument();
    expect(screen.getByText("Ukończono")).toBeInTheDocument();
  });

  it("translates failed notes and skipped attachments", async () => {
    serve({ "/finalize": () => answer({ error: "Note not found" }, 404) });
    uploadToSignedUrl.mockResolvedValue({ error: { message: "boom" } });
    await importFile(note("", resource("aGVsbG8=", "a.png")));

    expect(await screen.findByTestId("import-failed-list")).toHaveTextContent(
      "Nieudane notatkiBez tytułu — Nie znaleziono notatki",
    );
    expect(screen.getByTestId("import-skipped-list")).toHaveTextContent(
      "Pominięte załączniki (1)a.png w notatce „Bez tytułu” — nie udało się przesłać pliku",
    );
    expect(screen.getByText("Gotowe. Zaimportowane: 0, nieudane: 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ponów nieudane" })).toBeInTheDocument();
  });

  it("translates a quota stop", async () => {
    serve({
      "/finalize": () =>
        answer(
          {
            error: "quota",
            code: CONTENT_QUOTA_EXCEEDED_CODE,
            usedBytes: 25 * MEGABYTE,
            quotaBytes: 25 * MEGABYTE,
          },
          413,
        ),
    });
    await importFile(note("A") + note("B"));

    const quota = "Brak miejsca na notatki: zajęte 25 MB z 25 MB.";
    const error = await screen.findByTestId("import-error");
    expect(error).toHaveTextContent(quota);
    expect(error).toHaveTextContent("Pozostałe notatki nie zostały zaimportowane.");
    expect(screen.getByTestId("import-failed-list")).toHaveTextContent(`A — ${quota}`);
    expect(screen.getByText("Brak miejsca na notatki")).toBeInTheDocument();
  });

  it("translates a file that isn't valid", async () => {
    serve();
    await importFile("<note><title>A</note>");
    expect(await screen.findByTestId("import-error")).toHaveTextContent(
      "Nieprawidłowa notatka w pliku .enex: nie udało się odczytać XML",
    );
    expect(screen.getByText("Import się nie udał")).toBeInTheDocument();
  });
});

describe("TickTick import in Polish", () => {
  async function importCsv(csv: string) {
    const user = userEvent.setup();
    render(<ImportTickTickDialog onClose={vi.fn()} onComplete={vi.fn()} />, { wrapper: Polish });
    const file = new File([csv], "a.csv", { type: "text/csv" });
    file.text = () => Promise.resolve(csv);
    await user.upload(screen.getByTestId("ticktick-file-input"), file);
    await user.click(screen.getByRole("button", { name: "Importuj" }));
  }

  it("translates the item errors and the quota message of a batch", async () => {
    mockFetch.mockImplementation(() =>
      answer({
        notebookId: "nb-1",
        notesImported: 0,
        notesFailed: 2,
        errors: ['"Mleko": Failed to create note: boom', "Notes full: …"],
        contentQuotaExceeded: true,
        contentQuotaMessage: "Notes full: …",
      }),
    );
    await importCsv("List Name,Title\nDom,Mleko\nDom,Chleb");

    const error = await screen.findByTestId("ticktick-import-error");
    expect(error.textContent).toBe(
      "Zakończono z błędami:\nNie udało się zaimportować „Mleko”\nBrak miejsca na notatki: całe miejsce jest zajęte. Aby je zwolnić, usuń niepotrzebne notatki i opróżnij kosz.",
    );
    expect(screen.getByText("Nieudane: 2")).toBeInTheDocument();
  });

  it("translates a parser error that the parser throws in English", async () => {
    expect(() => parseTickTickCsv("a,b")).toThrow("Invalid TickTick export: header row not found");
    await importCsv("a,b");
    expect(await screen.findByTestId("ticktick-import-error")).toHaveTextContent(
      "Nieprawidłowy eksport z TickTick: brak wiersza nagłówka",
    );
  });

  it("translates a request that got no answer", async () => {
    mockFetch.mockRejectedValue(new TypeError("Failed to fetch"));
    await importCsv("List Name,Title\nDom,Mleko");
    expect(await screen.findByTestId("ticktick-import-error")).toHaveTextContent("Błąd sieci");
  });
});

describe("Evernote export in Polish", () => {
  const notebooks = [
    { id: "nb-1", name: "Dom", noteCount: 4 },
    { id: "nb-2", name: "Praca", noteCount: 1 },
  ];

  it("translates the dialog, its counts and an API error", async () => {
    const user = userEvent.setup();
    mockFetch.mockImplementationOnce(() => answer({ notebooks }));
    render(<ExportEvernoteDialog onClose={vi.fn()} />, { wrapper: Polish });
    expect(screen.getByText("Wczytywanie notatników…")).toBeInTheDocument();

    expect(await screen.findByTestId("export-counts")).toHaveTextContent("2 notatniki · 5 notatek");
    expect(screen.getByRole("button", { name: "Zaznacz wszystkie" })).toBeInTheDocument();

    mockFetch.mockImplementationOnce(() =>
      answer({ error: "Selected notebooks contain no notes" }, 404),
    );
    await user.click(screen.getByRole("button", { name: "Eksportuj" }));
    expect(await screen.findByTestId("export-error")).toHaveTextContent(
      "Wybrane notatniki nie zawierają notatek",
    );
  });

  it("says what failed for an API error without a translation", async () => {
    mockFetch.mockImplementationOnce(() => answer({ error: "boom" }, 500));
    render(<ExportEvernoteDialog onClose={vi.fn()} />, { wrapper: Polish });
    expect(await screen.findByTestId("export-error")).toHaveTextContent(
      "Nie udało się wczytać notatników",
    );
  });
});

describe("describeImportError", () => {
  it("keeps an unknown error's own text in English only", () => {
    const err = new TypeError("Failed to fetch");
    expect(describeImportError(err, "fallback", englishTranslator)).toBe("Failed to fetch");
    expect(describeImportError(err, "zapasowy", polish)).toBe("zapasowy");
    expect(describeImportError("not an error", "fallback", englishTranslator)).toBe("fallback");
  });

  it("carries an English message and a text per language", () => {
    const err = new ImportError(({ t }) => t("import.attachmentTooLarge", { limit: 25 }));
    expect(err.message).toBe("exceeds 25MB limit");
    expect(describeImportError(err, "zapasowy", polish)).toBe("załącznik przekracza limit 25 MB");
  });
});
