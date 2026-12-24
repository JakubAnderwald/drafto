import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, Suspense, type ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTranslator } from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { LanguageProvider } from "@/components/i18n/language-provider";
import { AppMenu } from "@/components/layout/app-menu";
import { AppShell } from "@/components/layout/app-shell";
import { NotebooksSidebar } from "@/components/notebooks/notebooks-sidebar";
import { NoteList } from "@/components/notes/note-list";
import { RelativeTime } from "@/components/notes/relative-time";
import { TrashList } from "@/components/notes/trash-list";
import { SearchOverlay } from "@/components/search/search-overlay";
import { displayNoteTitle } from "@/lib/note-title";

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  },
}));

vi.mock("next/navigation", () => {
  const router = { push: vi.fn() };
  return { useRouter: () => router, usePathname: () => "/" };
});

vi.mock("@/lib/supabase/client", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

// The editor has its own tests, and BlockNote needs canvas support that jsdom lacks.
vi.mock("@/components/notes/note-editor-panel", () => ({ NoteEditorPanel: () => null }));

vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({
    theme: "system" as const,
    resolvedTheme: "light" as const,
    setTheme: vi.fn(),
  }),
}));

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(body: unknown, status = 200): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

/** Answers `"<METHOD> <url>"` with its response. Anything else gets an empty list. */
function routeFetch(responses: Record<string, FakeResponse> = {}) {
  mockFetch.mockImplementation((url: string, init?: RequestInit) =>
    Promise.resolve(responses[`${init?.method ?? "GET"} ${url}`] ?? jsonResponse([])),
  );
}

async function renderPolish(children: ReactNode) {
  await act(async () => {
    render(
      <LanguageProvider locale="pl" messages={pl} preference="pl">
        <Suspense fallback={null}>{children}</Suspense>
      </LanguageProvider>,
    );
  });
}

function notebook(id: string, name: string, noteCount: number) {
  return {
    id,
    name,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    note_count: noteCount,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  routeFetch();
});

describe("displayNoteTitle in Polish", () => {
  const i18n = createTranslator("pl", pl);

  it("translates a blank and a stored default title, and never the user's own", () => {
    expect(displayNoteTitle("", i18n)).toBe("Bez tytułu");
    expect(displayNoteTitle(null, i18n)).toBe("Bez tytułu");
    expect(displayNoteTitle("Untitled", i18n)).toBe("Bez tytułu");
    expect(displayNoteTitle("Notes", i18n)).toBe("Notes");
  });
});

describe("NotebooksSidebar in Polish", () => {
  const notebooks = [
    notebook("nb-1", "Notes", 1),
    notebook("nb-2", "Work", 2),
    notebook("nb-5", "Home", 5),
  ];

  async function renderSidebar(initialNotebooks = notebooks) {
    await renderPolish(
      <NotebooksSidebar
        selectedNotebookId="nb-1"
        onSelectNotebook={vi.fn()}
        onSelectTrash={vi.fn()}
        initialNotebooks={initialNotebooks}
      />,
    );
  }

  it("shows Polish labels and plural counts, and keeps the user's notebook names", async () => {
    await renderSidebar();

    expect(screen.getByRole("heading", { name: "Notatniki" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Kosz" })).toBeInTheDocument();
    expect(screen.getAllByTestId("notebook-name").map((el) => el.textContent)).toEqual([
      "Notes",
      "Work",
      "Home",
    ]);
    expect(screen.getAllByTestId("notebook-note-count").map((el) => el.textContent)).toEqual([
      "1 notatka",
      "2 notatki",
      "5 notatek",
    ]);
  });

  it("shows the empty state", async () => {
    await renderSidebar([]);
    expect(
      screen.getByText("Nie masz jeszcze notatników. Utwórz pierwszy, aby zacząć."),
    ).toBeInTheDocument();
  });

  it("offers a retry when the notebooks don't load", async () => {
    routeFetch({ "GET /api/notebooks": jsonResponse({ error: "Failed" }, 500) });
    await renderSidebar([]);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Nie udało się wczytać notatników.");
    expect(within(alert).getByRole("button", { name: "Ponów" })).toBeInTheDocument();
  });

  it.each([
    [
      "a taken name",
      jsonResponse({ error: 'A notebook named "Plany" already exists.' }, 409),
      "Notatnik o nazwie „Plany” już istnieje. Wybierz inną nazwę.",
    ],
    [
      "any other failure",
      jsonResponse({ error: "Failed to check notebook names" }, 500),
      "Nie udało się utworzyć notatnika",
    ],
  ])("explains a create refused for %s", async (_case, response, expected) => {
    routeFetch({ "POST /api/notebooks": response });
    const user = userEvent.setup();
    await renderSidebar();

    await user.click(screen.getByRole("button", { name: "Nowy notatnik" }));
    await user.type(screen.getByPlaceholderText("Nazwa notatnika"), "Plany{Enter}");

    expect((await screen.findByTestId("notebook-name-error")).textContent).toBe(expected);
  });

  it("confirms a delete and explains why a notebook with notes can't go", async () => {
    routeFetch({
      "GET /api/notes/trash": jsonResponse([{ notebook_id: "nb-2" }]),
      "DELETE /api/notebooks/nb-2": jsonResponse(
        { error: "Cannot delete notebook with notes. Move or delete notes first." },
        409,
      ),
    });
    const user = userEvent.setup();
    await renderSidebar();

    await user.click(screen.getByRole("button", { name: "Usuń Work" }));

    expect(await screen.findByText("Usunąć „Work”?")).toBeInTheDocument();
    expect(
      await screen.findByText(
        "Notatki z tego notatnika, które są w koszu, zostaną trwale usunięte.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anuluj" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Usuń" }));

    expect(
      await screen.findByText(
        "Nie można usunąć notatnika, w którym są notatki. Najpierw przenieś je lub usuń.",
      ),
    ).toBeInTheDocument();
  });
});

describe("NoteList in Polish", () => {
  const props = {
    notebookId: "nb-1",
    selectedNoteId: null,
    onSelectNote: vi.fn(),
    onCreateNote: vi.fn(),
    onMoveNote: vi.fn(),
    onDeleteNote: vi.fn(),
    notebooks: [
      { id: "nb-1", name: "Notes" },
      { id: "nb-2", name: "Work" },
    ],
  };

  it("shows a stored default title as „Bez tytułu” and a Polish row menu", async () => {
    const updatedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const user = userEvent.setup();
    await renderPolish(
      <NoteList
        {...props}
        initialNotes={[
          { id: "note-1", title: "Untitled", updated_at: updatedAt },
          { id: "note-2", title: "Groceries", updated_at: updatedAt },
        ]}
      />,
    );

    expect(screen.getByRole("heading", { name: "Notatki" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nowa notatka" })).toBeInTheDocument();
    expect(screen.getByText("Bez tytułu")).toBeInTheDocument();
    expect(screen.getByText("Groceries")).toBeInTheDocument();
    expect(screen.queryByText("Untitled")).not.toBeInTheDocument();
    expect(screen.getAllByText("5 min temu")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Opcje notatki Bez tytułu" }));
    expect(screen.getByText("Usuń")).toBeInTheDocument();
    expect(screen.getByText("Przenieś do...")).toBeInTheDocument();
    expect(screen.getByText("Work")).toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    await renderPolish(<NoteList {...props} initialNotes={[]} />);
    expect(
      screen.getByText("Nie masz tu jeszcze notatek. Utwórz pierwszą, aby zacząć."),
    ).toBeInTheDocument();
  });
});

describe("RelativeTime in Polish", () => {
  it("formats an older date the Polish way", async () => {
    await renderPolish(<RelativeTime value="2020-03-15T12:00:00Z" />);
    expect(screen.getByText("15.03.2020")).toBeInTheDocument();
  });
});

describe("TrashList in Polish", () => {
  const props = { notebooks: [], onRestore: vi.fn(), onPermanentDelete: vi.fn() };

  it("shows a trashed note's title, notebook, age and actions", async () => {
    routeFetch({
      "GET /api/notes/trash": jsonResponse([
        {
          id: "note-1",
          title: "Untitled",
          notebook_id: "nb-gone",
          trashed_at: new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString(),
        },
      ]),
    });
    await renderPolish(<TrashList {...props} refreshTrigger={1} />);

    expect(screen.getByRole("heading", { name: "Kosz" })).toBeInTheDocument();
    expect(screen.getByText("Bez tytułu")).toBeInTheDocument();
    expect(screen.getByText("Nieznany")).toBeInTheDocument();
    expect(screen.getByText("2 dni temu")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Przywróć" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Usuń trwale" })).toBeInTheDocument();
  });

  it("says when the trash is empty", async () => {
    await renderPolish(<TrashList {...props} refreshTrigger={2} />);
    expect(screen.getByText("Kosz jest pusty.")).toBeInTheDocument();
  });
});

describe("SearchOverlay in Polish", () => {
  const url = "/api/notes/search?q=plan";

  async function search() {
    const user = userEvent.setup();
    await renderPolish(
      <SearchOverlay open onClose={vi.fn()} onSelectNote={vi.fn()} notebooks={[]} />,
    );
    await user.type(screen.getByPlaceholderText("Szukaj w notatkach i notatnikach..."), "plan");
  }

  it("shows a trashed result with a default title", async () => {
    routeFetch({
      [`GET ${url}`]: jsonResponse([
        {
          id: "note-1",
          title: "Untitled",
          notebook_id: "nb-gone",
          is_trashed: true,
          trashed_at: "2026-03-13T00:00:00Z",
          updated_at: "2026-03-13T00:00:00Z",
          content_snippet: "the plan",
        },
      ]),
    });
    await search();

    expect(screen.getByText("Wyszukiwanie...")).toBeInTheDocument();
    expect(await screen.findByText("Bez tytułu")).toBeInTheDocument();
    expect(screen.getByText("Nieznany")).toBeInTheDocument();
    expect(screen.getByText("Kosz")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zamknij wyszukiwanie" })).toBeInTheDocument();
  });

  it("says when nothing matches", async () => {
    await search();
    expect(await screen.findByText("Nie znaleziono notatek")).toBeInTheDocument();
  });

  it("says when the search failed", async () => {
    routeFetch({ [`GET ${url}`]: jsonResponse({ error: "Failed" }, 500) });
    await search();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Wyszukiwanie nie powiodło się — spróbuj ponownie");
    expect(within(alert).getByRole("button", { name: "Ponów" })).toBeInTheDocument();
  });
});

describe("AppMenu in Polish", () => {
  it("translates every item", async () => {
    const user = userEvent.setup();
    await renderPolish(
      <AppMenu
        onImportEvernote={vi.fn()}
        onImportTickTick={vi.fn()}
        onExportEvernote={vi.fn()}
        isAdmin
      />,
    );

    await user.click(screen.getByRole("button", { name: "Menu aplikacji" }));

    for (const label of [
      "Importuj z Evernote",
      "Importuj z TickTick",
      "Eksportuj do Evernote",
      "Ustawienia",
      "Administracja",
      "Wyloguj się",
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});

describe("AppShell in Polish", () => {
  const notebooks = [notebook("nb-1", "Notes", 0)];

  it("asks for a notebook and a note while none is selected", async () => {
    await renderPolish(<AppShell initialNotebooks={notebooks} />);

    expect(screen.getByText("Wybierz notatnik")).toBeInTheDocument();
    expect(screen.getByText("Wybierz notatkę")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Szukaj notatek" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zwiń listę notatników" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zwiń listę notatek" })).toBeInTheDocument();
  });

  it("says when a note couldn't be created", async () => {
    routeFetch({ "POST /api/notebooks/nb-1/notes": jsonResponse({ error: "Failed" }, 500) });
    const user = userEvent.setup();
    await renderPolish(
      <AppShell initialNotebooks={notebooks} initialNotebookId="nb-1" initialNotes={[]} />,
    );

    await user.click(screen.getByRole("button", { name: "Nowa notatka" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Nie udało się utworzyć notatki. Spróbuj ponownie.",
    );
  });
});
