import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, StrictMode } from "react";

// The route the shell renders on: `/` unless a test opens a route panel. One router
// object with a shared `push` spy, as Next's useRouter returns a stable instance.
const navigation = vi.hoisted(() => ({ pathname: "/", push: vi.fn() }));
vi.mock("next/navigation", () => {
  const router = { push: navigation.push };
  return {
    useRouter: () => router,
    usePathname: () => navigation.pathname,
  };
});

// The real overlay searches over fetch. Its own tests cover that; here it only needs to
// hand the shell a result, either one in a notebook or one in the trash.
vi.mock("@/components/search/search-overlay", () => ({
  SearchOverlay: ({
    onSelectNote,
  }: {
    onSelectNote: (noteId: string, notebookId: string, isTrashed: boolean) => void;
  }) => (
    <div data-testid="search-overlay">
      <button type="button" onClick={() => onSelectNote("note-2", "nb-1", false)}>
        Open search result
      </button>
      <button type="button" onClick={() => onSelectNote("note-9", "nb-1", true)}>
        Open trashed search result
      </button>
    </div>
  ),
}));

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  },
}));

// Mock BlockNote — the real editor requires canvas support that jsdom lacks
vi.mock("@blocknote/react", () => ({
  useCreateBlockNote: () => ({
    document: [],
  }),
  BlockNoteView: vi.fn(({ editor: _editor, theme: _theme }) => (
    <div data-testid="blocknote-editor">BlockNote Editor</div>
  )),
}));

vi.mock("@blocknote/mantine", () => ({
  BlockNoteView: vi.fn(({ editor: _editor, theme: _theme }) => (
    <div data-testid="blocknote-editor">BlockNote Editor</div>
  )),
}));

vi.mock("@blocknote/mantine/style.css", () => ({}));

// Most tests only need the editor to render, so autosave is a no-op by default.
// Tests that follow a save through to the note list set `autoSave.real` to run the
// real hook. The flag stays fixed for a whole test, so hook order is stable.
const autoSave = vi.hoisted(() => ({ real: false }));
vi.mock("@/hooks/use-auto-save", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-auto-save")>();
  return {
    useAutoSave: (options: Parameters<typeof actual.useAutoSave>[0]) =>
      autoSave.real
        ? actual.useAutoSave(options)
        : { saveStatus: "idle" as const, debouncedSave: vi.fn() },
  };
});

// The open note's `useNoteSync` subscribes to a realtime channel. Nothing here
// drives realtime, so the channel is inert and no real websocket is opened.
vi.mock("@/lib/supabase/client", () => {
  interface InertChannel {
    on: () => InertChannel;
    subscribe: () => InertChannel;
  }
  const channel: InertChannel = { on: () => channel, subscribe: () => channel };
  return {
    createClient: () => ({ channel: () => channel, removeChannel: async () => "ok" }),
  };
});

// Mock useTheme to avoid localStorage/matchMedia issues in jsdom
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({
    theme: "system" as const,
    resolvedTheme: "light" as const,
    setTheme: vi.fn(),
  }),
}));

// The shell reports the errors it catches and carries on from through reportError. One
// shared mock, so the module re-imported after vi.resetModules reports into it too.
const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("@/lib/report-error", () => ({ reportError }));

/** The reportError calls tagged `where`. */
const reportsFrom = (where: string) => reportError.mock.calls.filter((args) => args[1] === where);

/** The error message shown above the note list, if any. */
const actionAlert = () => within(screen.getByTestId("notes-pane")).queryByRole("alert");

const mockNotebooks = [
  { id: "nb-1", name: "Personal", created_at: "2026-01-01", updated_at: "2026-01-01" },
  { id: "nb-2", name: "Work", created_at: "2026-01-02", updated_at: "2026-01-02" },
];

const mockNotes = [
  { id: "note-1", title: "My First Note", updated_at: new Date().toISOString() },
  { id: "note-2", title: "My Second Note", updated_at: new Date().toISOString() },
];

const mockNote = {
  id: "note-1",
  title: "My First Note",
  content: null,
};

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

// Must re-import to reset the hasFetched ref in NotebooksSidebar and
// the module-level caches in NoteList / NoteEditorPanel
let AppShell: typeof import("@/components/layout/app-shell").AppShell;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  navigation.pathname = "/";

  try {
    window.localStorage.clear();
  } catch {
    // localStorage may not be available in all environments
  }

  mockFetch.mockImplementation((url: string) => {
    if (url === "/api/notebooks") {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(mockNotebooks),
      });
    }
    if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(mockNotes),
      });
    }
    if (typeof url === "string" && url.match(/\/api\/notes\//)) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(mockNote),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });

  const mod = await import("@/components/layout/app-shell");
  AppShell = mod.AppShell;
});

describe("AppShell", () => {
  it("renders the three-panel layout", async () => {
    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("Notebooks")).toBeInTheDocument();
    });
  });

  it("renders children", async () => {
    await act(async () => {
      render(
        <AppShell>
          <div>children content</div>
        </AppShell>,
      );
    });

    await waitFor(() => {
      expect(screen.getByText("children content")).toBeInTheDocument();
    });
  });

  it("shows 'Select a notebook' initially before any notebook is selected", async () => {
    // When notebooks load and one is selected, this text will disappear.
    // But if there are no notebooks, it should remain.
    mockFetch.mockImplementation((url: string) => {
      if (url === "/api/notebooks") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("Select a notebook")).toBeInTheDocument();
    });
  });

  it("shows 'Select a note' when a notebook is selected but no note is selected", async () => {
    await act(async () => {
      render(<AppShell />);
    });

    // After notebooks load, the first one gets auto-selected and notes load
    await waitFor(() => {
      expect(screen.getByText("Personal")).toBeInTheDocument();
    });

    // Notes panel should show the notes, and the main panel should show "Select a note"
    await waitFor(() => {
      expect(screen.getByText("Select a note")).toBeInTheDocument();
    });
  });

  it("loads notes when a notebook is selected", async () => {
    await act(async () => {
      render(<AppShell />);
    });

    // The NotebooksSidebar auto-selects the first notebook, triggering NoteList
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
      expect(screen.getByText("My Second Note")).toBeInTheDocument();
    });
  });

  it("loads the editor when a note is clicked", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    // Wait for notes to load
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Click on a note — this triggers a state update + Suspense for the editor
    await act(async () => {
      await user.click(screen.getByText("My First Note"));
    });

    // The editor panel should load with the note title in an input
    await waitFor(
      () => {
        expect(screen.getByDisplayValue("My First Note")).toBeInTheDocument();
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
  });

  it("has a sidebar, middle panel, and main area", async () => {
    const { container } = await act(async () => {
      return render(<AppShell />);
    });

    // The layout has aside, section, and main elements
    expect(container.querySelector("aside")).toBeInTheDocument();
    expect(container.querySelector("section")).toBeInTheDocument();
    expect(container.querySelector("main")).toBeInTheDocument();
  });

  it("creates a note when 'New note' button is clicked", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    // Wait for notes to load (notebook auto-selected → NoteList renders)
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Mock the POST response for creating a note
    const createdNote = { id: "note-new", title: "Untitled", content: null };
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST" && typeof url === "string" && url.includes("/notes")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(createdNote),
        });
      }
      if (typeof url === "string" && url.match(/\/api\/notes\//)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(createdNote),
        });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([...mockNotes, createdNote]),
        });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockNotebooks),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    // Click the "New note" button
    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });

    // Verify the POST was made to the notes endpoint
    await waitFor(() => {
      const postCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "POST",
      );
      expect(postCalls.length).toBeGreaterThan(0);
    });
  });

  it("handles failed note creation gracefully", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Mock a failed POST
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST") {
        return Promise.resolve({ ok: false, status: 500 });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockNotebooks),
        });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockNotes),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        new Error("Failed to create note: 500"),
        "app-shell:create-note",
        { extra: { status: 500, notebookId: "nb-1" } },
      );
    });
    expect(actionAlert()).toHaveTextContent("Couldn't create the note. Try again.");

    // Dismiss clears the message.
    await act(async () => {
      await user.click(within(screen.getByTestId("notes-pane")).getByText("Dismiss"));
    });
    expect(actionAlert()).not.toBeInTheDocument();
  });

  it("shows an error when creating a note fails on the network", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    const networkError = new Error("Network error");
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST") {
        return Promise.reject(networkError);
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(networkError, "app-shell:create-note", {
        extra: { notebookId: "nb-1" },
      });
    });
    expect(actionAlert()).toHaveTextContent("Couldn't create the note. Try again.");
  });

  it("clears the error when the next note is created or the notebook changes", async () => {
    const user = userEvent.setup();
    let failPost = true;

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST") {
        return Promise.resolve(
          failPost
            ? { ok: false, status: 500 }
            : { ok: true, json: () => Promise.resolve({ id: "note-new" }) },
        );
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([...mockNotes]) });
      }
      if (typeof url === "string" && url.match(/\/api\/notes\//)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ id: "note-new", title: "", content: null }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });
    await waitFor(() => {
      expect(actionAlert()).toHaveTextContent("Couldn't create the note. Try again.");
    });

    // The next create clears it.
    failPost = false;
    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });
    await waitFor(() => {
      expect(actionAlert()).not.toBeInTheDocument();
    });

    // A notebook switch clears it too.
    failPost = true;
    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });
    await waitFor(() => {
      expect(actionAlert()).toHaveTextContent("Couldn't create the note. Try again.");
    });
    await act(async () => {
      await user.click(within(screen.getByTestId("notebooks-pane")).getByText("Work"));
    });
    await waitFor(() => {
      expect(actionAlert()).not.toBeInTheDocument();
    });
  });

  it("reports but doesn't show a create that fails after the user switched notebooks", async () => {
    const user = userEvent.setup();
    // Set when the POST is sent; answering it with a 500 is up to the test.
    const post: { fail?: () => void } = {};

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST") {
        return new Promise((resolve) => {
          post.fail = () => resolve({ ok: false, status: 500 });
        });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([...mockNotes]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // The POST is held while the user moves to another notebook.
    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });
    expect(post.fail).toBeDefined();
    await act(async () => {
      await user.click(within(screen.getByTestId("notebooks-pane")).getByText("Work"));
    });

    await act(async () => {
      post.fail?.();
    });

    await waitFor(() => {
      expect(reportsFrom("app-shell:create-note")).toHaveLength(1);
    });
    expect(actionAlert()).not.toBeInTheDocument();

    // Going back to the notebook the create started in doesn't bring it up either.
    await act(async () => {
      await user.click(within(screen.getByTestId("notebooks-pane")).getByText("Personal"));
    });
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });
    expect(actionAlert()).not.toBeInTheDocument();
  });

  it("neither reports nor shows an error when creating a note finds the session expired", async () => {
    const user = userEvent.setup();
    // jsdom reports the redirect to /login as an unimplemented navigation.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "POST") {
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: "Unauthorized" }),
        });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      await user.click(screen.getByLabelText("New note"));
    });

    await waitFor(() => {
      const postCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "POST",
      );
      expect(postCalls.length).toBe(1);
    });
    expect(reportError).not.toHaveBeenCalledWith(
      expect.anything(),
      "app-shell:create-note",
      expect.anything(),
    );
    expect(actionAlert()).not.toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it("moves a note via the move menu", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    // Wait for notebooks and notes to load
    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Click the move button on the first note
    await act(async () => {
      await user.click(screen.getByLabelText("Actions for My First Note"));
    });

    // Select the target notebook "Work"
    await act(async () => {
      await user.click(screen.getByRole("menuitem", { name: "Work" }));
    });

    // Verify the PATCH request was made with the notebook_id
    await waitFor(() => {
      const patchCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "PATCH",
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      const [url, options] = patchCalls[0];
      expect(url).toContain("/api/notes/note-1");
      expect(JSON.parse((options as { body: string }).body)).toEqual({
        notebook_id: "nb-2",
      });
    });
  });

  it("handles failed note move gracefully", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Mock a failed PATCH
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "PATCH") {
        return Promise.resolve({ ok: false, status: 500 });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockNotebooks),
        });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockNotes),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    // Open move menu and click target
    await act(async () => {
      await user.click(screen.getByLabelText("Actions for My First Note"));
    });
    await act(async () => {
      await user.click(screen.getByRole("menuitem", { name: "Work" }));
    });

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        new Error("Failed to move note: 500"),
        "app-shell:move-note",
        { extra: { status: 500, noteId: "note-1" } },
      );
    });
    expect(actionAlert()).toHaveTextContent("Couldn't move the note.");
  });

  it("deletes a note via the action menu", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Click the actions button on the first note
    await act(async () => {
      await user.click(screen.getByLabelText("Actions for My First Note"));
    });

    // Click "Delete" in the menu
    await act(async () => {
      await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    });

    // Verify the DELETE request was made
    await waitFor(() => {
      const deleteCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "DELETE",
      );
      expect(deleteCalls.length).toBeGreaterThan(0);
      expect(deleteCalls[0][0]).toContain("/api/notes/note-1");
    });
  });

  it("shows trash button in sidebar", async () => {
    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("Notebooks")).toBeInTheDocument();
    });

    // Trash button should be visible
    expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
  });

  it("shows notebook loading state in the sidebar", async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === "/api/notebooks") {
        return new Promise(() => {}); // never resolves
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    expect(screen.getByTestId("sidebar-skeleton")).toBeInTheDocument();
  });

  it("switches to trash view when trash button is clicked", async () => {
    const user = userEvent.setup();
    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string) => {
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });
  });

  it("restores a note from trash via the trash view", async () => {
    const user = userEvent.setup();
    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "PATCH") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Restore"));
    });

    // The PATCH request should have been made to restore the note
    await waitFor(() => {
      const patchCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "PATCH",
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      expect(JSON.parse((patchCalls[0][1] as { body: string }).body)).toEqual({
        is_trashed: false,
      });
    });
  });

  // #475: a successful restore refreshes the lists, as a failed one already did. The
  // trash refetch is the regression check. Going back to the notebook also bumps the
  // trigger, so the second half checks the whole flow rather than the restore's bump.
  it("refreshes the lists after a successful restore, and the notebook lists the note", async () => {
    const user = userEvent.setup();
    const now = new Date().toISOString();
    let trashedNotes = [
      { id: "t-1", title: "Restored Note", notebook_id: "nb-1", trashed_at: now },
    ];
    let personalNotes = mockNotes;
    const trashFetches = () =>
      mockFetch.mock.calls.filter(([url]) => url === "/api/notes/trash").length;

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      const respond = (data: unknown) =>
        Promise.resolve({ ok: true, json: () => Promise.resolve(data) });
      if (options?.method === "PATCH" && url === "/api/notes/t-1") {
        // The server now has the note back in its notebook and out of the trash.
        trashedNotes = [];
        personalNotes = [{ id: "t-1", title: "Restored Note", updated_at: now }, ...mockNotes];
        return respond({});
      }
      if (url === "/api/notebooks") return respond(mockNotebooks);
      if (url === "/api/notes/trash") return respond(trashedNotes);
      if (url === "/api/notebooks/nb-1/notes") return respond(personalNotes);
      if (url.match(/\/api\/notebooks\/[^/]+\/notes$/)) return respond([]);
      return respond({});
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });
    expect(screen.queryByText("Restored Note")).not.toBeInTheDocument();

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("Restored Note")).toBeInTheDocument();
    });
    const trashFetchesBeforeRestore = trashFetches();

    await act(async () => {
      await user.click(screen.getByText("Restore"));
    });

    // The success bump changes every list's cache key, so the trash is fetched again.
    await waitFor(() => {
      expect(trashFetches()).toBeGreaterThan(trashFetchesBeforeRestore);
    });
    await waitFor(() => {
      expect(screen.getByText("Trash is empty.")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Personal"));
    });

    await waitFor(() => {
      expect(screen.getByText("Restored Note")).toBeInTheDocument();
    });
    expect(screen.getByText("My First Note")).toBeInTheDocument();
  });

  it("permanently deletes a note from trash", async () => {
    const user = userEvent.setup();
    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "DELETE") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Delete forever"));
    });

    // The DELETE request should have been made for permanent deletion
    await waitFor(() => {
      const deleteCalls = mockFetch.mock.calls.filter(
        (args) => (args[1] as { method?: string } | undefined)?.method === "DELETE",
      );
      expect(deleteCalls.length).toBeGreaterThan(0);
      expect(deleteCalls[0][0]).toContain("/api/notes/t-1/permanent");
    });
  });

  it("handles network error on restore with rollback", async () => {
    const user = userEvent.setup();

    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "PATCH") {
        return Promise.reject(new Error("Network error"));
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Restore"));
    });

    // Note should be rolled back (reappear) after failed restore
    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });
    expect(reportError).toHaveBeenCalledWith(new Error("Network error"), "app-shell:restore-note", {
      extra: { noteId: "t-1" },
    });
  });

  it("handles network error on permanent delete with rollback", async () => {
    const user = userEvent.setup();

    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "DELETE") {
        return Promise.reject(new Error("Network error"));
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Delete forever"));
    });

    // Note should be rolled back (reappear) after failed permanent delete
    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });
    expect(reportError).toHaveBeenCalledWith(
      new Error("Network error"),
      "app-shell:permanent-delete-note",
      { extra: { noteId: "t-1" } },
    );
  });

  it("handles network error on note move gracefully", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Mock a network error on PATCH
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "PATCH") {
        return Promise.reject(new Error("Network error"));
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    // Open move menu and click target
    await act(async () => {
      await user.click(screen.getByLabelText("Actions for My First Note"));
    });
    await act(async () => {
      await user.click(screen.getByRole("menuitem", { name: "Work" }));
    });

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(new Error("Network error"), "app-shell:move-note", {
        extra: { noteId: "note-1" },
      });
    });
    expect(actionAlert()).toHaveTextContent("Couldn't move the note.");
  });

  it("handles network error on note delete gracefully", async () => {
    const user = userEvent.setup();

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByText("My First Note")).toBeInTheDocument();
    });

    // Open the note first: a failed delete must leave it selected.
    await act(async () => {
      await user.click(screen.getByText("My First Note"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("note-item-active")).toHaveTextContent("My First Note");
    });

    // Mock a network error on DELETE
    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "DELETE") {
        return Promise.reject(new Error("Network error"));
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        // A fresh array, like a real response: the list only adopts a refetch whose
        // data differs by reference from the last one it was given.
        return Promise.resolve({ ok: true, json: () => Promise.resolve([...mockNotes]) });
      }
      if (typeof url === "string" && url.match(/\/api\/notes\//)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNote) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      await user.click(screen.getByLabelText("Actions for My First Note"));
    });
    await act(async () => {
      await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    });

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        new Error("Network error"),
        "app-shell:delete-note",
        {
          extra: { noteId: "note-1" },
        },
      );
    });
    expect(actionAlert()).toHaveTextContent("Couldn't delete the note.");

    // The refresh brings the note back, and it is still the selected one: the
    // selection only moves once a delete succeeds.
    await waitFor(() => {
      expect(screen.getByTestId("note-item-active")).toHaveTextContent("My First Note");
      expect(screen.getByLabelText("Note title")).toHaveValue("My First Note");
    });
  });

  // #461: deleting the open note used to select the next one at once, which refetched
  // the list while the DELETE was still in flight. A list served before the DELETE
  // committed brought the note back, and the success path never refreshed, so it
  // stayed as a zombie row. Every test here renders in StrictMode, which runs state
  // updaters twice.
  describe("removing the open note waits for the server", () => {
    interface ListRow {
      id: string;
      title: string;
      updated_at: string;
    }

    interface HeldRequest {
      /** The server applies the change and answers 200. */
      release: () => void;
      /** The server changes nothing and answers 500. */
      fail: () => void;
      /** The server changes nothing and answers 401: the session expired. */
      expireSession: () => void;
    }

    const CREATED_AT = "2026-11-01T10:00:00.000Z";

    // The fake server's rows per notebook. A DELETE or PATCH is held until the test
    // settles it, and only changes the rows then, so a list fetched while it is held
    // still contains the note.
    let server: Record<string, ListRow[]>;
    // List fetches and held requests, in the order they reached the server.
    let log: string[];
    // The editor's note fetches, kept apart from `log`: each one means the editor
    // loaded a note, or re-suspended and lost its caret and unsaved edits (ADR-0032).
    let noteFetches: string[];
    let held: HeldRequest[];

    function findNote(noteId: string): { notebookId: string; row: ListRow } | null {
      for (const [notebookId, rows] of Object.entries(server)) {
        const row = rows.find((r) => r.id === noteId);
        if (row) return { notebookId, row };
      }
      return null;
    }

    beforeEach(() => {
      log = [];
      noteFetches = [];
      held = [];
      server = {
        "nb-1": [
          ...mockNotes.map((note) => ({ ...note })),
          { id: "note-3", title: "My Third Note", updated_at: CREATED_AT },
        ],
        "nb-2": [],
      };

      const respond = (body: unknown, status = 200) =>
        Promise.resolve({
          ok: status >= 200 && status < 300,
          status,
          json: () => Promise.resolve(body),
        });

      function hold(label: string, apply: () => void) {
        log.push(`${label} sent`);
        return new Promise((resolve) => {
          held.push({
            release: () => {
              apply();
              log.push(`${label} done`);
              resolve(respond({}));
            },
            fail: () => {
              log.push(`${label} failed`);
              resolve(respond({ error: "Internal error" }, 500));
            },
            expireSession: () => {
              log.push(`${label} unauthorized`);
              resolve(respond({ error: "Unauthorized" }, 401));
            },
          });
        });
      }

      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url === "/api/notebooks") return respond(mockNotebooks);

        const list = /^\/api\/notebooks\/([^/]+)\/notes$/.exec(url);
        if (list) {
          log.push(`GET ${list[1]} list`);
          return respond(server[list[1]].map((row) => ({ ...row })));
        }

        const noteMatch = /^\/api\/notes\/([^/]+)$/.exec(url);
        const found = noteMatch ? findNote(noteMatch[1]) : null;
        if (found) {
          const { notebookId, row } = found;
          if (init?.method === "DELETE") {
            return hold(`DELETE ${row.id}`, () => {
              server[notebookId] = server[notebookId].filter((r) => r.id !== row.id);
            });
          }
          if (init?.method === "PATCH") {
            const { notebook_id: target } = JSON.parse(String(init.body)) as {
              notebook_id: string;
            };
            return hold(`PATCH ${row.id}`, () => {
              server[notebookId] = server[notebookId].filter((r) => r.id !== row.id);
              server[target] = [row, ...server[target]];
            });
          }
          noteFetches.push(row.id);
          return respond({ ...row, content: null, created_at: CREATED_AT, is_trashed: false });
        }

        return respond({}, 404);
      });
    });

    const notesPane = () => within(screen.getByTestId("notes-pane"));

    /** What reached the server from `entry` on. */
    const logFrom = (entry: string) => log.slice(log.indexOf(entry));

    async function renderAndOpen(user: ReturnType<typeof userEvent.setup>, title: string) {
      await act(async () => {
        render(
          <StrictMode>
            <AppShell />
          </StrictMode>,
        );
      });
      await waitFor(() => {
        expect(notesPane().getByText(title)).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(notesPane().getByText(title));
      });
      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent(title);
        expect(screen.getByLabelText("Note title")).toHaveValue(title);
      });
    }

    async function chooseAction(
      user: ReturnType<typeof userEvent.setup>,
      title: string,
      action: string,
    ) {
      const heldBefore = held.length;
      await act(async () => {
        await user.click(screen.getByLabelText(`Actions for ${title}`));
      });
      await act(async () => {
        await user.click(screen.getByRole("menuitem", { name: action }));
      });
      await waitFor(() => {
        expect(held).toHaveLength(heldBefore + 1);
      });
    }

    async function expectOpen(title: string) {
      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent(title);
        expect(screen.getByLabelText("Note title")).toHaveValue(title);
      });
    }

    it("never lets a list fetched before the DELETE landed bring the note back", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");

      await chooseAction(user, "My First Note", "Delete");

      // The row goes at once, and nothing refetches the list while the DELETE is held:
      // the server would still return the note.
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      expect(logFrom("DELETE note-1 sent")).toEqual(["DELETE note-1 sent"]);
      // The editor keeps the note open until the server confirms the delete.
      expect(screen.getByLabelText("Note title")).toHaveValue("My First Note");

      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent("My Second Note");
        expect(screen.getByLabelText("Note title")).toHaveValue("My Second Note");
      });
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      // One list fetch, and only once the server has applied the delete.
      expect(logFrom("DELETE note-1 sent")).toEqual([
        "DELETE note-1 sent",
        "DELETE note-1 done",
        "GET nb-1 list",
      ]);
      // The editor loads the next note once, and never refetches the deleted one.
      expect(noteFetches).toEqual(["note-1", "note-2"]);
    });

    it("drops a deleted note that a row click's refetch brought back", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");
      await chooseAction(user, "My First Note", "Delete");

      // Opening another note refetches the list while the DELETE is still held, so
      // the response still contains the deleted note. The note picked is not the one
      // the delete would select next ("My Second Note"), so only keeping the user's
      // pick explains which note ends up open.
      await act(async () => {
        await user.click(notesPane().getByText("My Third Note"));
      });
      await waitFor(() => {
        expect(notesPane().getByText("My First Note")).toBeInTheDocument();
      });

      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      });
      // The note the user picked while the DELETE was held stays selected, and the
      // refresh after the DELETE leaves its editor alone.
      await expectOpen("My Third Note");
      expect(logFrom("DELETE note-1 done")).toEqual(["DELETE note-1 done", "GET nb-1 list"]);
      expect(noteFetches).toEqual(["note-1", "note-3"]);
    });

    it("keeps the open note when a different note is deleted", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My Third Note");

      await chooseAction(user, "My First Note", "Delete");
      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(logFrom("DELETE note-1 sent")).toEqual([
          "DELETE note-1 sent",
          "DELETE note-1 done",
          "GET nb-1 list",
        ]);
      });
      await expectOpen("My Third Note");
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      // The list refresh doesn't reach the editor: refetching the open note would
      // re-suspend it and drop the caret and any edit not yet saved (ADR-0032).
      expect(noteFetches).toEqual(["note-3"]);
    });

    // Removing notes faster than the server answers: the open note, then the note
    // that would be selected after it. The next selection must skip a note whose own
    // DELETE is in flight or done, whichever DELETE lands first, and the list must
    // not be refetched until both have landed.
    it.each([
      // Note 1 lands first: the next selection skips note 2, whose DELETE is held.
      { order: "in order", first: 0, second: 1, openBetween: "My Third Note" },
      // Note 2 lands first: note 1 is still open, so the selection stays on it.
      { order: "out of order", first: 1, second: 0, openBetween: "My First Note" },
    ])(
      "skips a note being deleted when overlapping deletes land $order",
      async ({ first, second, openBetween }) => {
        const user = userEvent.setup();
        await renderAndOpen(user, "My First Note");

        await chooseAction(user, "My First Note", "Delete");
        await chooseAction(user, "My Second Note", "Delete");
        expect(notesPane().queryByText("My Second Note")).not.toBeInTheDocument();

        await act(async () => {
          held[first].release();
        });
        // Nothing refetches the list while the other DELETE is held.
        const listFetches = () =>
          logFrom("DELETE note-1 sent").filter((entry) => entry.startsWith("GET"));
        expect(listFetches()).toEqual([]);
        await waitFor(() => {
          expect(screen.getByLabelText("Note title")).toHaveValue(openBetween);
        });

        await act(async () => {
          held[second].release();
        });

        await expectOpen("My Third Note");
        expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
        expect(notesPane().queryByText("My Second Note")).not.toBeInTheDocument();
        // One list fetch, after both DELETEs landed.
        expect(listFetches()).toEqual(["GET nb-1 list"]);
        expect(log.at(-1)).toBe("GET nb-1 list");
        // The editor loads note 3 once: the list refresh after the second DELETE
        // doesn't refetch it.
        expect(noteFetches).toEqual(["note-1", "note-3"]);
      },
    );

    it("clears the selection when the deleted note was the last one", async () => {
      server["nb-1"] = [{ id: "note-only", title: "Only Note", updated_at: CREATED_AT }];
      const user = userEvent.setup();
      await renderAndOpen(user, "Only Note");

      await chooseAction(user, "Only Note", "Delete");
      expect(notesPane().getByText("No notes yet. Create one to get started.")).toBeInTheDocument();
      // The selection only clears once the server confirms the delete.
      expect(screen.getByLabelText("Note title")).toHaveValue("Only Note");

      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(screen.getByText("Select a note")).toBeInTheDocument();
      });
      expect(screen.queryByLabelText("Note title")).not.toBeInTheDocument();
      expect(screen.queryByTestId("note-item-active")).not.toBeInTheDocument();
      await waitFor(() => {
        expect(
          notesPane().getByText("No notes yet. Create one to get started."),
        ).toBeInTheDocument();
      });
      expect(logFrom("DELETE note-only sent")).toEqual([
        "DELETE note-only sent",
        "DELETE note-only done",
        "GET nb-1 list",
      ]);
      expect(noteFetches).toEqual(["note-only"]);
    });

    it("brings the note back still selected when the server rejects the delete", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");
      await chooseAction(user, "My First Note", "Delete");
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();

      await act(async () => {
        held[0].fail();
      });

      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent("My First Note");
        expect(screen.getByLabelText("Note title")).toHaveValue("My First Note");
      });
      expect(notesPane().getByText("My Second Note")).toBeInTheDocument();
      expect(reportError).toHaveBeenCalledWith(
        new Error("Failed to delete note: 500"),
        "app-shell:delete-note",
        { extra: { status: 500, noteId: "note-1" } },
      );
      expect(notesPane().getByRole("alert")).toHaveTextContent("Couldn't delete the note.");
      expect(logFrom("DELETE note-1 sent")).toEqual([
        "DELETE note-1 sent",
        "DELETE note-1 failed",
        "GET nb-1 list",
      ]);
      // The note never left the editor, so the refresh doesn't refetch it.
      expect(noteFetches).toEqual(["note-1"]);
    });

    it("reports but doesn't show a delete that fails after the user switched notebooks", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");
      await chooseAction(user, "My First Note", "Delete");

      await act(async () => {
        await user.click(within(screen.getByTestId("notebooks-pane")).getByText("Work"));
      });
      await waitFor(() => {
        expect(
          notesPane().getByText("No notes yet. Create one to get started."),
        ).toBeInTheDocument();
      });

      await act(async () => {
        held[0].fail();
      });

      await waitFor(() => {
        expect(reportsFrom("app-shell:delete-note")).toHaveLength(1);
      });
      expect(notesPane().queryByRole("alert")).not.toBeInTheDocument();
    });

    it("still shows a delete that fails after a later delete started", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");
      await chooseAction(user, "My First Note", "Delete");
      await chooseAction(user, "My Second Note", "Delete");

      // The first note's DELETE fails after the second one started: that note is
      // still in the notebook, so the user is told.
      await act(async () => {
        held[0].fail();
      });
      await waitFor(() => {
        expect(notesPane().getByRole("alert")).toHaveTextContent("Couldn't delete the note.");
      });

      // The second DELETE landing doesn't clear it.
      await act(async () => {
        held[1].release();
      });
      await waitFor(() => {
        expect(log.at(-1)).toBe("GET nb-1 list");
      });
      expect(notesPane().getByRole("alert")).toHaveTextContent("Couldn't delete the note.");
    });

    it("leaves the selection and the list alone when the session expired", async () => {
      // jsdom reports the redirect to /login as an unimplemented navigation.
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");
      await chooseAction(user, "My First Note", "Delete");

      await act(async () => {
        held[0].expireSession();
      });

      // The page is on its way to the sign-in screen: nothing is selected or
      // refetched with the expired session.
      expect(screen.getByLabelText("Note title")).toHaveValue("My First Note");
      expect(logFrom("DELETE note-1 sent")).toEqual([
        "DELETE note-1 sent",
        "DELETE note-1 unauthorized",
      ]);
      // Not an error to report or show.
      expect(reportError).not.toHaveBeenCalledWith(
        expect.anything(),
        "app-shell:delete-note",
        expect.anything(),
      );
      expect(notesPane().queryByRole("alert")).not.toBeInTheDocument();
      consoleSpy.mockRestore();
    });

    it("selects the next note only after a move lands, then refetches the list once", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My First Note");

      await chooseAction(user, "My First Note", "Work");

      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      expect(logFrom("PATCH note-1 sent")).toEqual(["PATCH note-1 sent"]);
      expect(screen.getByLabelText("Note title")).toHaveValue("My First Note");

      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent("My Second Note");
        expect(screen.getByLabelText("Note title")).toHaveValue("My Second Note");
      });
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      expect(logFrom("PATCH note-1 sent")).toEqual([
        "PATCH note-1 sent",
        "PATCH note-1 done",
        "GET nb-1 list",
      ]);
      expect(server["nb-2"].map((row) => row.id)).toEqual(["note-1"]);
      expect(noteFetches).toEqual(["note-1", "note-2"]);
    });

    it("keeps the open note loaded when a different note is moved", async () => {
      const user = userEvent.setup();
      await renderAndOpen(user, "My Third Note");

      await chooseAction(user, "My First Note", "Work");
      await act(async () => {
        held[0].release();
      });

      await waitFor(() => {
        expect(logFrom("PATCH note-1 sent")).toEqual([
          "PATCH note-1 sent",
          "PATCH note-1 done",
          "GET nb-1 list",
        ]);
      });
      await expectOpen("My Third Note");
      expect(notesPane().queryByText("My First Note")).not.toBeInTheDocument();
      expect(noteFetches).toEqual(["note-3"]);
    });
  });

  it("handles failed restore (non-ok response) with rollback", async () => {
    const user = userEvent.setup();

    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "PATCH") {
        return Promise.resolve({ ok: false, status: 500 });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Restore"));
    });

    // Note should be rolled back (reappear) after failed restore
    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });
    // Reported once, by the outer catch.
    expect(reportsFrom("app-shell:restore-note")).toHaveLength(1);
    expect(reportError).toHaveBeenCalledWith(
      new Error("Failed to restore note: 500"),
      "app-shell:restore-note",
      { extra: { noteId: "t-1" } },
    );
  });

  it("handles failed permanent delete (non-ok response) with rollback", async () => {
    const user = userEvent.setup();

    const mockTrashedNotes = [
      {
        id: "t-1",
        title: "Trashed Note",
        notebook_id: "nb-1",
        trashed_at: new Date().toISOString(),
      },
    ];

    mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === "DELETE") {
        return Promise.resolve({ ok: false, status: 500 });
      }
      if (url === "/api/notebooks") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
      }
      if (url === "/api/notes/trash") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
      }
      if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    await act(async () => {
      render(<AppShell />);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /Trash/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });

    await act(async () => {
      await user.click(screen.getByText("Delete forever"));
    });

    // Note should be rolled back (reappear) after failed permanent delete
    await waitFor(() => {
      expect(screen.getByText("Trashed Note")).toBeInTheDocument();
    });
    expect(reportsFrom("app-shell:permanent-delete-note")).toHaveLength(1);
    expect(reportError).toHaveBeenCalledWith(
      new Error("Failed to permanently delete note: 500"),
      "app-shell:permanent-delete-note",
      { extra: { noteId: "t-1" } },
    );
  });

  // A title typed into a new note used to stay "Untitled" in the list until the note
  // was reopened: the save's patch carried no title, and coming back to the notebook
  // reused the list cached before the save.
  describe("note list after a title autosave", () => {
    interface ListRow {
      id: string;
      title: string;
      updated_at: string;
    }

    const CREATED_AT = "2026-10-17T10:00:00.000Z";

    // The fake server's rows per notebook. Rows are replaced, never mutated, so a
    // list the client fetched earlier keeps exactly what it was given.
    let server: Record<string, ListRow[]>;
    let patchCount: number;
    let listFetchCount: number;

    function findNote(noteId: string): { notebookId: string; row: ListRow } | null {
      for (const [notebookId, rows] of Object.entries(server)) {
        const row = rows.find((r) => r.id === noteId);
        if (row) return { notebookId, row };
      }
      return null;
    }

    beforeEach(() => {
      autoSave.real = true;
      vi.useFakeTimers({ shouldAdvanceTime: true });
      patchCount = 0;
      listFetchCount = 0;
      server = {
        "nb-1": mockNotes.map((note) => ({ ...note })),
        "nb-2": [{ id: "note-w", title: "Work plan", updated_at: CREATED_AT }],
      };

      const respond = (body: unknown) =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      // GET and PATCH /api/notes/:id both return the whole row, like the real route.
      const fullRow = (row: ListRow) => ({
        ...row,
        content: null,
        created_at: CREATED_AT,
        is_trashed: false,
      });

      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url === "/api/notebooks") return respond(mockNotebooks);

        const list = /^\/api\/notebooks\/([^/]+)\/notes$/.exec(url);
        if (list) {
          const notebookId = list[1];
          if (init?.method === "POST") {
            const row = { id: "note-new", title: "Untitled", updated_at: CREATED_AT };
            server[notebookId] = [row, ...server[notebookId]];
            return respond(fullRow(row));
          }
          listFetchCount += 1;
          return respond(server[notebookId].map((row) => ({ ...row })));
        }

        const noteMatch = /^\/api\/notes\/([^/]+)$/.exec(url);
        const found = noteMatch ? findNote(noteMatch[1]) : null;
        if (found) {
          if (init?.method === "PATCH") {
            patchCount += 1;
            const changes = JSON.parse(String(init.body)) as { title?: unknown };
            const saved: ListRow = {
              ...found.row,
              title: typeof changes.title === "string" ? changes.title : found.row.title,
              updated_at: new Date(Date.parse(CREATED_AT) + patchCount * 60_000).toISOString(),
            };
            server[found.notebookId] = server[found.notebookId].map((row) =>
              row.id === saved.id ? saved : row,
            );
            return respond(fullRow(saved));
          }
          return respond(fullRow(found.row));
        }

        return respond({});
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      autoSave.real = false;
    });

    /** Create a note, type `title` into it and let the autosave land. */
    async function createNoteAndTypeTitle(
      user: ReturnType<typeof userEvent.setup>,
      title: string,
    ): Promise<{ listFetchesBeforeSave: number }> {
      await act(async () => {
        render(<AppShell />);
      });
      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByLabelText("New note"));
      });
      const titleInput = await screen.findByLabelText("Note title");
      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent("Untitled");
      });
      const listFetchesBeforeSave = listFetchCount;

      await user.clear(titleInput);
      await user.type(titleInput, title);
      // Past the 500 ms autosave debounce.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await waitFor(() => {
        expect(screen.getByTestId("save-status-badge")).toHaveTextContent("Saved");
      });
      expect(findNote("note-new")?.row.title).toBe(title);

      return { listFetchesBeforeSave };
    }

    it("shows the saved title in the list row with no reopen or reload", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const { listFetchesBeforeSave } = await createNoteAndTypeTitle(user, "Groceries");

      await waitFor(() => {
        expect(screen.getByTestId("note-item-active")).toHaveTextContent("Groceries");
      });
      // Patched in place: a refetch would re-suspend the editor being typed in.
      expect(listFetchCount).toBe(listFetchesBeforeSave);
      expect(screen.getByLabelText("Note title")).toHaveValue("Groceries");
    });

    it("still shows the saved title after switching to another notebook and back", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await createNoteAndTypeTitle(user, "Groceries");

      await act(async () => {
        await user.click(screen.getByText("Work"));
      });
      await waitFor(() => {
        expect(screen.getByText("Work plan")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByText("Personal"));
      });

      await waitFor(() => {
        expect(screen.getByText("Groceries")).toBeInTheDocument();
      });
      expect(screen.queryByText("Untitled")).not.toBeInTheDocument();
    });
  });

  describe("tablet layout — collapsible sidebar", () => {
    it("renders a sidebar toggle button", async () => {
      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Toggle sidebar")).toBeInTheDocument();
    });

    it("shows backdrop when sidebar toggle is clicked", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      // Backdrop should not be visible initially
      expect(container.querySelector("[data-testid='sidebar-backdrop']")).not.toBeInTheDocument();

      // Click the toggle button to open sidebar
      await act(async () => {
        await user.click(screen.getByLabelText("Toggle sidebar"));
      });

      // Backdrop should now be visible
      expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();
    });

    it("closes sidebar when backdrop is clicked", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      // Open sidebar
      await act(async () => {
        await user.click(screen.getByLabelText("Toggle sidebar"));
      });

      expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();

      // Click backdrop to close
      await act(async () => {
        await user.click(screen.getByTestId("sidebar-backdrop"));
      });

      // Backdrop should disappear
      expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
    });

    it("closes sidebar when a notebook is selected", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Personal")).toBeInTheDocument();
      });

      // Open sidebar
      await act(async () => {
        await user.click(screen.getByLabelText("Toggle sidebar"));
      });

      expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();

      // Click a notebook — sidebar should close
      await act(async () => {
        await user.click(screen.getByText("Work"));
      });

      expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
    });

    it("closes sidebar when trash is selected", async () => {
      const user = userEvent.setup();
      const mockTrashedNotes = [
        {
          id: "t-1",
          title: "Trashed Note",
          notebook_id: "nb-1",
          trashed_at: new Date().toISOString(),
        },
      ];

      mockFetch.mockImplementation((url: string) => {
        if (url === "/api/notebooks") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
        }
        if (url === "/api/notes/trash") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
        }
        if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
      });

      // Open sidebar
      await act(async () => {
        await user.click(screen.getByLabelText("Toggle sidebar"));
      });

      expect(screen.getByTestId("sidebar-backdrop")).toBeInTheDocument();

      // Click Trash — sidebar should close
      await act(async () => {
        await user.click(screen.getByRole("button", { name: /Trash/i }));
      });

      expect(screen.queryByTestId("sidebar-backdrop")).not.toBeInTheDocument();
    });

    it("sidebar has responsive CSS classes for tablet overlay", async () => {
      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const aside = container.querySelector("aside");
      expect(aside).toBeInTheDocument();

      // Sidebar should have fixed positioning on tablet (sm:fixed) and lg:static on desktop
      expect(aside?.className).toContain("sm:fixed");
      expect(aside?.className).toContain("lg:static");
      expect(aside?.className).toContain("lg:translate-x-0");
      expect(aside?.className).toContain("sm:transition-transform");
    });

    it("toggles sidebar translate class when opened and closed", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const aside = container.querySelector("aside");

      // Initially closed — should have -translate-x-full
      expect(aside?.className).toContain("-translate-x-full");
      expect(aside?.className).not.toContain(" translate-x-0");

      // Open sidebar
      await act(async () => {
        await user.click(screen.getByLabelText("Toggle sidebar"));
      });

      // Now open — should have translate-x-0 (not the -translate-x-full)
      expect(aside?.className).toContain("translate-x-0");
      expect(aside?.className).not.toContain("-translate-x-full");
    });
  });

  describe("mobile layout — single-panel navigation", () => {
    it("renders 'Back to notebooks' button in the note list panel", async () => {
      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      // After notebooks auto-select, the note list shows with a mobile back button
      expect(screen.getByLabelText("Back to notebooks")).toBeInTheDocument();
    });

    it("renders 'Back to notes' button when editor is open", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      // Click a note to open the editor
      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });

      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Back to notes")).toBeInTheDocument();
    });

    it("clicking 'Back to notebooks' clears notebook selection", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      // Wait for notebooks to auto-select
      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      const aside = container.querySelector("aside");
      const section = container.querySelector("section");

      // After auto-select, mobileView is "notes":
      // sidebar should be hidden, note list should be flex
      expect(aside?.className).toContain("hidden");
      expect(section?.className).toContain("flex");

      // Click back to notebooks
      await act(async () => {
        await user.click(screen.getByLabelText("Back to notebooks"));
      });

      // After going back, mobileView is "notebooks":
      // sidebar should be flex, note list should be hidden
      expect(aside?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(section?.className).toContain("hidden");
    });

    it("clicking 'Back to notes' clears note selection and returns to notes view", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      // Click a note to go to editor
      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });

      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });

      const section = container.querySelector("section");
      const main = container.querySelector("main");

      // mobileView is "editor": note list hidden, editor visible
      expect(section?.className).toContain("hidden");
      expect(main?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);

      // Click back to notes
      await act(async () => {
        await user.click(screen.getByLabelText("Back to notes"));
      });

      // mobileView is "notes": note list visible, editor hidden
      expect(section?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(main?.className).toContain("hidden");
    });

    it("the word 'Back' is part of the 'Back to notes' button, so tapping it goes back", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });

      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });

      const backButton = screen.getByRole("button", { name: "Back to notes" });
      const backLabel = within(backButton).getByText("Back", { exact: true });

      await act(async () => {
        await user.click(backLabel);
      });

      const section = container.querySelector("section");
      const main = container.querySelector("main");
      expect(section?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(main?.className).toContain("hidden");
      expect(screen.queryByRole("button", { name: "Back to notes" })).not.toBeInTheDocument();
    });

    it("sidebar has mobile-responsive CSS (w-full on mobile, sm:w-60 on tablet)", async () => {
      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const aside = container.querySelector("aside");
      expect(aside?.className).toContain("w-full");
      expect(aside?.className).toContain("sm:w-60");
    });

    it("note list section has mobile-responsive CSS (w-full on mobile, sm:w-[300px] on tablet)", async () => {
      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const section = container.querySelector("section");
      expect(section?.className).toContain("w-full");
      expect(section?.className).toContain("sm:w-[300px]");
    });

    it("editor has mobile-responsive CSS (sm:flex for tablet+)", async () => {
      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const main = container.querySelector("main");
      expect(main?.className).toContain("sm:flex");
    });

    it("mobile back button shows 'Trash' label when viewing trash", async () => {
      const user = userEvent.setup();
      const mockTrashedNotes = [
        {
          id: "t-1",
          title: "Trashed Note",
          notebook_id: "nb-1",
          trashed_at: new Date().toISOString(),
        },
      ];

      mockFetch.mockImplementation((url: string) => {
        if (url === "/api/notebooks") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotebooks) });
        }
        if (url === "/api/notes/trash") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockTrashedNotes) });
        }
        if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockNotes) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Trash/i })).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByRole("button", { name: /Trash/i }));
      });

      await waitFor(() => {
        expect(screen.getByText("Trashed Note")).toBeInTheDocument();
      });

      // The mobile back button header should show "Trash" label
      const backButton = screen.getByLabelText("Back to notebooks");
      expect(backButton.parentElement?.textContent).toContain("Trash");
    });

    it("navigates full mobile stack: notebooks → notes → editor → back to notes → back to notebooks", async () => {
      const user = userEvent.setup();

      // Start with empty notebooks to prevent auto-selection
      mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
        if (url === "/api/notebooks" && !options?.method) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockNotebooks),
          });
        }
        if (typeof url === "string" && url.match(/\/api\/notebooks\/[^/]+\/notes$/)) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockNotes),
          });
        }
        if (typeof url === "string" && url.match(/\/api\/notes\//)) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockNote),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      // Wait for notebooks to load and auto-select
      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });

      // State: notes view (notebook auto-selected)
      const aside = container.querySelector("aside");
      const section = container.querySelector("section");
      const main = container.querySelector("main");

      expect(aside?.className).toContain("hidden");
      expect(section?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(main?.className).toContain("hidden");

      // Navigate to editor by clicking a note
      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });

      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });

      // State: editor view
      expect(aside?.className).toContain("hidden");
      expect(section?.className).toContain("hidden");
      expect(main?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);

      // Navigate back to notes
      await act(async () => {
        await user.click(screen.getByLabelText("Back to notes"));
      });

      // State: notes view
      expect(aside?.className).toContain("hidden");
      expect(section?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(main?.className).toContain("hidden");

      // Navigate back to notebooks
      await act(async () => {
        await user.click(screen.getByLabelText("Back to notebooks"));
      });

      // State: notebooks view
      expect(aside?.className).toMatch(/(?:^|\s)flex(?:\s|$)/);
      expect(section?.className).toContain("hidden");
      expect(main?.className).toContain("hidden");
    });
  });

  describe("desktop layout — collapsible panes", () => {
    it("renders a collapse button for the notebook list", async () => {
      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Collapse notebook list")).toBeInTheDocument();
    });

    it("renders a collapse button for the note list", async () => {
      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Collapse note list")).toBeInTheDocument();
    });

    it("does not render expand rails when both panes are expanded", async () => {
      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("notebooks-rail")).not.toBeInTheDocument();
      expect(screen.queryByTestId("notes-rail")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Show notebook list")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Show note list")).not.toBeInTheDocument();
    });

    it("collapsing notebooks adds lg:hidden to the notebooks pane and shows expand button", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const notebooksPane = screen.getByTestId("notebooks-pane");
      expect(notebooksPane.className).not.toContain("lg:hidden");

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse notebook list"));
      });

      expect(notebooksPane.className).toContain("lg:hidden");
      expect(screen.getByLabelText("Show notebook list")).toBeInTheDocument();
    });

    it("collapsing notes adds lg:hidden to the notes pane and shows expand button", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const notesPane = screen.getByTestId("notes-pane");
      expect(notesPane.className).not.toContain("lg:hidden");

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse note list"));
      });

      expect(notesPane.className).toContain("lg:hidden");
      expect(screen.getByLabelText("Show note list")).toBeInTheDocument();
    });

    it("expanding from the rail restores the pane", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const notebooksPane = screen.getByTestId("notebooks-pane");

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse notebook list"));
      });
      expect(notebooksPane.className).toContain("lg:hidden");

      await act(async () => {
        await user.click(screen.getByLabelText("Show notebook list"));
      });
      expect(notebooksPane.className).not.toContain("lg:hidden");
      expect(screen.queryByLabelText("Show notebook list")).not.toBeInTheDocument();
      expect(screen.queryByTestId("notebooks-rail")).not.toBeInTheDocument();
    });

    it("each pane collapses independently", async () => {
      const user = userEvent.setup();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      const notebooksPane = screen.getByTestId("notebooks-pane");
      const notesPane = screen.getByTestId("notes-pane");

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse notebook list"));
      });

      expect(notebooksPane.className).toContain("lg:hidden");
      expect(notesPane.className).not.toContain("lg:hidden");

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse note list"));
      });

      expect(notebooksPane.className).toContain("lg:hidden");
      expect(notesPane.className).toContain("lg:hidden");

      // Each collapsed pane should be replaced by its own rail
      expect(screen.getByTestId("notebooks-rail")).toBeInTheDocument();
      expect(screen.getByTestId("notes-rail")).toBeInTheDocument();
      expect(screen.getByLabelText("Show notebook list")).toBeInTheDocument();
      expect(screen.getByLabelText("Show note list")).toBeInTheDocument();
    });

    it("collapsing notebooks renders a rail before the notes pane, not inside the editor", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse notebook list"));
      });

      const rail = screen.getByTestId("notebooks-rail");
      const notesPane = screen.getByTestId("notes-pane");
      const main = container.querySelector("main");
      if (!main) throw new Error("main element should be present");

      // The rail sits between the notebooks pane and the notes pane so the user
      // can clearly see which column the expand handle belongs to.
      expect(
        rail.compareDocumentPosition(notesPane) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(main.contains(rail)).toBe(false);
      expect(notesPane.contains(rail)).toBe(false);

      const expandBtn = screen.getByLabelText("Show notebook list");
      expect(rail.contains(expandBtn)).toBe(true);
    });

    it("collapsing notes renders a rail between the notebooks pane and the editor", async () => {
      const user = userEvent.setup();

      const { container } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse note list"));
      });

      const rail = screen.getByTestId("notes-rail");
      const aside = container.querySelector("aside");
      const main = container.querySelector("main");
      if (!aside || !main) throw new Error("aside and main should both be present");

      expect(aside.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rail.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(main.contains(rail)).toBe(false);

      const expandBtn = screen.getByLabelText("Show note list");
      expect(rail.contains(expandBtn)).toBe(true);
    });

    it("persists collapse state across remounts via localStorage", async () => {
      const user = userEvent.setup();

      const { unmount } = await act(async () => {
        return render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      await act(async () => {
        await user.click(screen.getByLabelText("Collapse notebook list"));
      });

      expect(screen.getByTestId("notebooks-pane").className).toContain("lg:hidden");

      // Unmount and re-render — module state + localStorage should restore collapse
      unmount();

      await act(async () => {
        render(<AppShell />);
      });

      await waitFor(() => {
        expect(screen.getByText("Notebooks")).toBeInTheDocument();
      });

      expect(screen.getByTestId("notebooks-pane").className).toContain("lg:hidden");
      expect(screen.getByLabelText("Show notebook list")).toBeInTheDocument();
    });
  });

  describe("route panel — a page beside the lists takes the editor's column", () => {
    /** Whether `className` has `token` as a whole class, not as part of `sm:hidden`. */
    const hasClass = (className: string | undefined, token: string) =>
      (className ?? "").split(/\s+/).includes(token);

    const createdNote = { id: "note-new", title: "Untitled", content: null };

    /** Answers the create POST with `createdNote`, and everything else as `beforeEach` does. */
    function mockCreateNote(ok: boolean) {
      const fallback = mockFetch.getMockImplementation();
      mockFetch.mockImplementation((url: string, options?: { method?: string }) => {
        if (options?.method === "POST" && /\/api\/notebooks\/[^/]+\/notes$/.test(url)) {
          return Promise.resolve({
            ok,
            status: ok ? 201 : 500,
            json: () => Promise.resolve(ok ? createdNote : {}),
          });
        }
        return fallback?.(url, options);
      });
    }

    async function renderOn(pathname: string) {
      navigation.pathname = pathname;
      const view = await act(async () =>
        render(
          <AppShell>
            {pathname === "/" ? null : <div data-testid="admin-stats">Product metrics</div>}
          </AppShell>,
        ),
      );
      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });
      return view;
    }

    it("on /, shows the editor column with its placeholder and hides the route panel", async () => {
      const { container } = await renderOn("/");

      const main = container.querySelector("main");
      expect(hasClass(main?.className, "sm:flex")).toBe(true);
      expect(within(main as HTMLElement).getByText("Select a note")).toBeInTheDocument();
      expect(hasClass(screen.getByTestId("route-panel").className, "hidden")).toBe(true);
      expect(hasClass(screen.getByTestId("route-panel").className, "block")).toBe(false);
    });

    it("on /admin/stats, hides the editor at every width and shows the page in its place", async () => {
      const { container } = await renderOn("/admin/stats");

      const main = container.querySelector("main");
      expect(hasClass(main?.className, "hidden")).toBe(true);
      expect(hasClass(main?.className, "sm:flex")).toBe(false);
      expect(hasClass(main?.className, "flex")).toBe(false);

      const panel = screen.getByTestId("route-panel");
      expect(hasClass(panel.className, "block")).toBe(true);
      expect(hasClass(panel.className, "flex-1")).toBe(true);
      expect(hasClass(panel.className, "min-w-0")).toBe(true);
      expect(within(panel).getByTestId("admin-stats")).toBeInTheDocument();
      // The editor's placeholder is not beside the page.
      expect(main?.contains(screen.getByText("Select a note"))).toBe(true);
      expect(panel.contains(screen.getByText("Select a note"))).toBe(false);
    });

    it("keeps the open note's editor mounted while a route panel covers it", async () => {
      const user = userEvent.setup();
      navigation.pathname = "/";
      const view = await act(async () => render(<AppShell>{null}</AppShell>));
      await waitFor(() => {
        expect(screen.getByText("My First Note")).toBeInTheDocument();
      });
      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });
      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });
      const editor = screen.getByTestId("blocknote-editor");

      navigation.pathname = "/admin/stats";
      await act(async () => {
        view.rerender(
          <AppShell>
            <div data-testid="admin-stats">Product metrics</div>
          </AppShell>,
        );
      });

      const main = view.container.querySelector("main");
      expect(hasClass(main?.className, "hidden")).toBe(true);
      expect(hasClass(main?.className, "sm:flex")).toBe(false);
      // The same editor element: the note was not unmounted or reloaded.
      expect(screen.getByTestId("blocknote-editor")).toBe(editor);
      expect(within(screen.getByTestId("route-panel")).getByTestId("admin-stats")).toBeVisible();
    });

    it("in the phone view, shows only the route panel; the lists keep sm:flex", async () => {
      await renderOn("/admin/stats");

      const notebooksPane = screen.getByTestId("notebooks-pane");
      const notesPane = screen.getByTestId("notes-pane");
      expect(hasClass(notebooksPane.className, "hidden")).toBe(true);
      expect(hasClass(notebooksPane.className, "sm:flex")).toBe(true);
      expect(hasClass(notesPane.className, "hidden")).toBe(true);
      expect(hasClass(notesPane.className, "sm:flex")).toBe(true);
      expect(hasClass(screen.getByTestId("route-panel").className, "block")).toBe(true);
    });

    it("clicking a note row closes the route panel", async () => {
      const user = userEvent.setup();
      await renderOn("/admin/stats");

      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });

      expect(navigation.push).toHaveBeenCalledWith("/");
    });

    it("clicking a note row on / doesn't navigate", async () => {
      const user = userEvent.setup();
      await renderOn("/");

      await act(async () => {
        await user.click(screen.getByText("My First Note"));
      });
      await waitFor(() => {
        expect(screen.getByTestId("blocknote-editor")).toBeInTheDocument();
      });

      expect(navigation.push).not.toHaveBeenCalled();
    });

    it("choosing a search result in a notebook closes the route panel", async () => {
      const user = userEvent.setup();
      await renderOn("/admin/stats");

      await act(async () => {
        await user.click(screen.getByLabelText("Search notes"));
      });
      await act(async () => {
        await user.click(screen.getByText("Open search result"));
      });

      expect(navigation.push).toHaveBeenCalledWith("/");
    });

    it("choosing a trashed search result leaves the route panel open", async () => {
      const user = userEvent.setup();
      await renderOn("/admin/stats");
      const fallback = mockFetch.getMockImplementation();
      mockFetch.mockImplementation((url: string, options?: { method?: string }) =>
        url === "/api/notes/trash"
          ? Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
          : fallback?.(url, options),
      );

      await act(async () => {
        await user.click(screen.getByLabelText("Search notes"));
      });
      await act(async () => {
        await user.click(screen.getByText("Open trashed search result"));
      });

      expect(screen.queryByTestId("search-overlay")).not.toBeInTheDocument();
      expect(navigation.push).not.toHaveBeenCalled();
    });

    it("choosing a search result on / doesn't navigate", async () => {
      const user = userEvent.setup();
      await renderOn("/");

      await act(async () => {
        await user.click(screen.getByLabelText("Search notes"));
      });
      await act(async () => {
        await user.click(screen.getByText("Open search result"));
      });

      expect(screen.queryByTestId("search-overlay")).not.toBeInTheDocument();
      expect(navigation.push).not.toHaveBeenCalled();
    });

    it("creating a note closes the route panel once the note exists", async () => {
      const user = userEvent.setup();
      await renderOn("/admin/stats");
      mockCreateNote(true);

      await act(async () => {
        await user.click(screen.getByLabelText("New note"));
      });

      await waitFor(() => {
        expect(navigation.push).toHaveBeenCalledWith("/");
      });
    });

    it("a failed create leaves the route panel open", async () => {
      const user = userEvent.setup();
      await renderOn("/admin/stats");
      mockCreateNote(false);

      await act(async () => {
        await user.click(screen.getByLabelText("New note"));
      });

      await waitFor(() => {
        expect(actionAlert()).toBeInTheDocument();
      });
      expect(navigation.push).not.toHaveBeenCalled();
    });

    it("creating a note on / doesn't navigate", async () => {
      const user = userEvent.setup();
      await renderOn("/");
      mockCreateNote(true);

      await act(async () => {
        await user.click(screen.getByLabelText("New note"));
      });

      await waitFor(() => {
        const posts = mockFetch.mock.calls.filter(
          (args) => (args[1] as { method?: string } | undefined)?.method === "POST",
        );
        expect(posts.length).toBe(1);
      });
      expect(navigation.push).not.toHaveBeenCalled();
    });
  });
});
