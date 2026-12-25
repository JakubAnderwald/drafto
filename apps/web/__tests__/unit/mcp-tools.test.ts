import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  },
}));

const {
  listNotebooks,
  listNotes,
  readNote,
  searchNotes,
  createNotebook,
  createNote,
  updateNote,
  moveNote,
  trashNote,
  renameNotebook,
  deleteNotebook,
} = await import("@/lib/api/mcp-tools");

type MockFn = ReturnType<typeof vi.fn>;

function createMockSupabase(fromImpl: MockFn, rpcImpl?: MockFn) {
  return {
    from: fromImpl,
    rpc: rpcImpl ?? vi.fn(),
  } as never;
}

function chainOk(data: unknown) {
  return {
    select: () => ({
      eq: () => ({
        order: () => Promise.resolve({ data, error: null }),
        eq: () => ({
          order: () => Promise.resolve({ data, error: null }),
          eq: () => ({
            order: () => Promise.resolve({ data, error: null }),
            single: () => Promise.resolve({ data, error: null }),
          }),
          single: () => Promise.resolve({ data, error: null }),
        }),
        single: () => Promise.resolve({ data, error: null }),
      }),
    }),
    insert: () => ({
      select: () => ({
        single: () => Promise.resolve({ data, error: null }),
      }),
    }),
    update: () => ({
      eq: () => ({
        eq: () => ({
          select: () => ({
            single: () => Promise.resolve({ data, error: null }),
          }),
        }),
        select: () => ({
          single: () => Promise.resolve({ data, error: null }),
        }),
      }),
    }),
  };
}

function chainErr(message: string) {
  return {
    select: () => ({
      eq: () => ({
        order: () => Promise.resolve({ data: null, error: { message } }),
        eq: () => ({
          order: () => Promise.resolve({ data: null, error: { message } }),
          eq: () => ({
            order: () => Promise.resolve({ data: null, error: { message } }),
          }),
        }),
        single: () => Promise.resolve({ data: null, error: { message } }),
      }),
    }),
    insert: () => ({
      select: () => ({
        single: () => Promise.resolve({ data: null, error: { message } }),
      }),
    }),
    update: () => ({
      eq: () => ({
        eq: () => ({
          select: () => ({
            single: () => Promise.resolve({ data: null, error: { message } }),
          }),
        }),
      }),
    }),
  };
}

describe("listNotebooks", () => {
  it("returns notebooks on success", async () => {
    const notebooks = [{ id: "nb-1", name: "Notes" }];
    const supabase = createMockSupabase(vi.fn(() => chainOk(notebooks)));

    const result = await listNotebooks(supabase, "user-1");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(notebooks);
  });

  it("returns error on failure", async () => {
    const supabase = createMockSupabase(vi.fn(() => chainErr("Query failed")));

    const result = await listNotebooks(supabase, "user-1");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Query failed");
  });
});

describe("listNotes", () => {
  it("returns notes on success", async () => {
    const notes = [{ id: "note-1", title: "Test" }];
    const supabase = createMockSupabase(vi.fn(() => chainOk(notes)));

    const result = await listNotes(supabase, "user-1", "nb-1");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(notes);
  });
});

describe("readNote", () => {
  it("returns note content as markdown", async () => {
    const note = {
      id: "note-1",
      title: "Test Note",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Hello", styles: {} }], children: [] },
      ],
      notebook_id: "nb-1",
      is_trashed: false,
      created_at: "2026-01-01",
      updated_at: "2026-01-02",
    };
    const notebook = { name: "My Notebook" };

    const mockFrom = vi.fn((table: string) => {
      if (table === "notes") return chainOk(note);
      if (table === "notebooks") return chainOk(notebook);
      return chainOk(null);
    });

    const result = await readNote(createMockSupabase(mockFrom), "user-1", "note-1");
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("# Test Note");
    expect(result.content[0].text).toContain("Hello");
    expect(result.content[0].text).toContain("My Notebook");
  });

  it("returns error when note not found", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: null, error: { message: "Not found" } }),
            }),
          }),
        }),
      })),
    );

    const result = await readNote(supabase, "user-1", "bad-id");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Note not found");
  });
});

describe("searchNotes", () => {
  it("calls search_notes_for_user for the key's user and returns its rows", async () => {
    const results = [
      {
        id: "note-1",
        title: "Match",
        notebook_id: "nb-1",
        is_trashed: false,
        trashed_at: null,
        updated_at: "2026-12-18T00:00:00Z",
        content_snippet: "the body text that matched",
      },
    ];
    const from = vi.fn();
    const rpc = vi.fn(() => Promise.resolve({ data: results, error: null }));
    const supabase = createMockSupabase(from, rpc);

    const result = await searchNotes(supabase, "user-1", "test");

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(results);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("search_notes_for_user", {
      target_user_id: "user-1",
      search_query: "test",
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("returns an empty list when the RPC returns no data", async () => {
    const rpc = vi.fn(() => Promise.resolve({ data: null, error: null }));
    const supabase = createMockSupabase(vi.fn(), rpc);

    const result = await searchNotes(supabase, "user-1", "nothing");

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([]);
  });

  it("returns error on RPC failure", async () => {
    const rpc = vi.fn(() => Promise.resolve({ data: null, error: { message: "Query error" } }));
    const supabase = createMockSupabase(vi.fn(), rpc);

    const result = await searchNotes(supabase, "user-1", "test");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error: Query error");
  });

  it.each([
    ["100%", "100\\%"],
    ["snake_case", "snake\\_case"],
    ["C:\\tmp", "C:\\\\tmp"],
    ["trail\\", "trail\\\\"],
    ["%_\\", "\\%\\_\\\\"],
  ])("escapes LIKE wildcards in %j before calling the RPC", async (query, escaped) => {
    const rpc = vi.fn(() => Promise.resolve({ data: [], error: null }));
    const supabase = createMockSupabase(vi.fn(), rpc);

    await searchNotes(supabase, "user-1", query);

    expect(rpc).toHaveBeenCalledWith("search_notes_for_user", {
      target_user_id: "user-1",
      search_query: escaped,
    });
  });
});

describe("createNotebook", () => {
  it("creates notebook successfully", async () => {
    const nb = { id: "nb-new", name: "New" };
    const supabase = createMockSupabase(
      vi.fn(() => ({
        // The paged name read finds no other notebooks.
        select: () => ({
          eq: () => ({
            order: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }),
          }),
        }),
        insert: () => ({
          select: () => ({ single: () => Promise.resolve({ data: nb, error: null }) }),
        }),
      })),
    );

    const result = await createNotebook(supabase, "user-1", "New");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(nb);
  });

  it("PrimeTestLab 11035 M-01: refuses a name the user already has, ignoring case", async () => {
    const insert = vi.fn();
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            order: () => ({
              limit: () =>
                Promise.resolve({ data: [{ id: "nb-1", name: "Project Ideas" }], error: null }),
            }),
          }),
        }),
        insert,
      })),
    );

    const result = await createNotebook(supabase, "user-1", " project ideas ");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Error: A notebook named "Project Ideas" already exists. Choose a different name.',
    );
    expect(insert).not.toHaveBeenCalled();
  });

  it("PrimeTestLab 11035 M-01: reports a failure to read the names instead of creating", async () => {
    const insert = vi.fn();
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: null, error: { message: "db down" } }),
            }),
          }),
        }),
        insert,
      })),
    );

    const result = await createNotebook(supabase, "user-1", "New");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error: db down");
    expect(insert).not.toHaveBeenCalled();
  });
});

describe("createNote", () => {
  it("creates note with markdown content", async () => {
    const noteData = { id: "note-new", title: "Hello" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(noteData)));

    const result = await createNote(supabase, "user-1", "nb-1", "Hello", "# Content");
    expect(result.isError).toBeUndefined();
  });

  it("creates note without content", async () => {
    const noteData = { id: "note-new", title: "Hello" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(noteData)));

    const result = await createNote(supabase, "user-1", "nb-1", "Hello");
    expect(result.isError).toBeUndefined();
  });

  it("returns error when notebook not found", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: null, error: { message: "not found" } }),
            }),
          }),
        }),
      })),
    );

    const result = await createNote(supabase, "user-1", "bad-nb", "Title");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Notebook not found");
  });
});

describe("updateNote", () => {
  it("updates title successfully", async () => {
    const updated = { id: "note-1", title: "New Title", updated_at: "2026-01-02" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(updated)));

    const result = await updateNote(supabase, "user-1", "note-1", "New Title");
    expect(result.isError).toBeUndefined();
  });

  it("updates content with markdown", async () => {
    const updated = { id: "note-1", title: "Title", updated_at: "2026-01-02" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(updated)));

    const result = await updateNote(supabase, "user-1", "note-1", undefined, "# New content");
    expect(result.isError).toBeUndefined();
  });

  it("returns error when no fields provided", async () => {
    const supabase = createMockSupabase(vi.fn());

    const result = await updateNote(supabase, "user-1", "note-1");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No fields to update");
  });
});

describe("note writes refused for the content quota", () => {
  const QUOTA_ERROR = {
    code: "P0001",
    message: "content_quota_exceeded",
    details: "used_bytes=26214400 quota_bytes=26214400 note_bytes=10",
  };

  it("createNote returns the shared notes-full message", async () => {
    const supabase = createMockSupabase(
      vi.fn((table: string) =>
        table === "notebooks"
          ? chainOk({ id: "nb-1" })
          : {
              insert: () => ({
                select: () => ({
                  single: () => Promise.resolve({ data: null, error: QUOTA_ERROR }),
                }),
              }),
            },
      ),
    );

    const result = await createNote(supabase, "user-1", "nb-1", "Hello", "# Content");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error: Notes full: you've used 25 MB of your 25 MB for notes. Delete notes you no longer need and empty the trash to free space.",
    );
  });

  it("updateNote returns the shared notes-full message", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        update: () => ({
          eq: () => ({
            eq: () => ({
              select: () => ({
                single: () => Promise.resolve({ data: null, error: QUOTA_ERROR }),
              }),
            }),
          }),
        }),
      })),
    );

    const result = await updateNote(supabase, "user-1", "note-1", undefined, "# More");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Error: Notes full:/);
  });

  it("updateNote keeps the database message for any other failure", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        update: () => ({
          eq: () => ({
            eq: () => ({
              select: () => ({
                single: () => Promise.resolve({ data: null, error: { message: "boom" } }),
              }),
            }),
          }),
        }),
      })),
    );

    const result = await updateNote(supabase, "user-1", "note-1", "Title");
    expect(result.content[0].text).toBe("Error: boom");
  });
});

describe("moveNote", () => {
  it("moves note successfully", async () => {
    const moved = { id: "note-1", title: "Test", notebook_id: "nb-2" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(moved)));

    const result = await moveNote(supabase, "user-1", "note-1", "nb-2");
    expect(result.isError).toBeUndefined();
  });

  it("returns error when target notebook not found", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: null, error: { message: "not found" } }),
            }),
          }),
        }),
      })),
    );

    const result = await moveNote(supabase, "user-1", "note-1", "bad-nb");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Target notebook not found");
  });
});

describe("trashNote", () => {
  it("trashes note successfully", async () => {
    const trashed = { id: "note-1", title: "Test" };
    const supabase = createMockSupabase(vi.fn(() => chainOk(trashed)));

    const result = await trashNote(supabase, "user-1", "note-1");
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("moved to trash");
  });
});

describe("renameNotebook", () => {
  it("renames a notebook and trims the name", async () => {
    const updateSpy = vi.fn(() => ({
      eq: () => ({
        eq: () => ({
          select: () => ({
            single: () => Promise.resolve({ data: { id: "nb-1", name: "Renamed" }, error: null }),
          }),
        }),
      }),
    }));
    const supabase = createMockSupabase(
      vi.fn(() => ({
        // The existence check (select → eq → eq → single), then the paged name read
        // (select → eq → order → limit).
        select: () => ({
          eq: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: { id: "nb-1" }, error: null }),
            }),
            order: () => ({
              limit: () => Promise.resolve({ data: [{ id: "nb-1", name: "Old" }], error: null }),
            }),
          }),
        }),
        update: updateSpy,
      })),
    );

    const result = await renameNotebook(supabase, "user-1", "nb-1", "  Renamed  ");
    expect(result.isError).toBeUndefined();
    expect(updateSpy).toHaveBeenCalledWith({ name: "Renamed" });
    expect(JSON.parse(result.content[0].text)).toEqual({ id: "nb-1", name: "Renamed" });
  });

  it("rejects an empty name", async () => {
    const supabase = createMockSupabase(vi.fn());

    const result = await renameNotebook(supabase, "user-1", "nb-1", "   ");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("cannot be empty");
  });

  it("returns error when the notebook is not found or not owned", async () => {
    const supabase = createMockSupabase(
      vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: null, error: { message: "not found" } }),
            }),
          }),
        }),
      })),
    );

    const result = await renameNotebook(supabase, "user-1", "bad-nb", "New");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Notebook not found");
  });

  describe("PrimeTestLab 11035 M-01: duplicate names", () => {
    const names = [
      { id: "nb-1", name: "Project Ideas" },
      { id: "nb-2", name: "Recipes" },
    ];

    // The existence check (select → eq → eq → single), then the paged name read
    // (select → eq → order → limit).
    function buildSupabase(update: ReturnType<typeof vi.fn>) {
      return createMockSupabase(
        vi.fn(() => ({
          select: (columns: string) => ({
            eq: () =>
              columns === "id, name"
                ? { order: () => ({ limit: () => Promise.resolve({ data: names, error: null }) }) }
                : {
                    eq: () => ({
                      single: () => Promise.resolve({ data: { id: "nb-1" }, error: null }),
                    }),
                  },
          }),
          update,
        })),
      );
    }

    it("refuses another notebook's name", async () => {
      const update = vi.fn();

      const result = await renameNotebook(buildSupabase(update), "user-1", "nb-1", "recipes");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        'Error: A notebook named "Recipes" already exists. Choose a different name.',
      );
      expect(update).not.toHaveBeenCalled();
    });

    it("lets a notebook change only the case of its own name", async () => {
      const update = vi.fn(() => ({
        eq: () => ({
          eq: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: "nb-1", name: "PROJECT IDEAS" }, error: null }),
            }),
          }),
        }),
      }));

      const result = await renameNotebook(buildSupabase(update), "user-1", "nb-1", "PROJECT IDEAS");
      expect(result.isError).toBeUndefined();
      expect(update).toHaveBeenCalledWith({ name: "PROJECT IDEAS" });
    });
  });
});

describe("deleteNotebook", () => {
  function buildSupabase(opts: {
    existing?: { id: string; name: string } | null;
    existingError?: { message: string } | null;
    count?: number;
    countError?: { message: string } | null;
    deleteError?: { message: string } | null;
  }) {
    const deleteSpy = vi.fn(() => ({
      eq: () => ({
        eq: () => Promise.resolve({ error: opts.deleteError ?? null }),
      }),
    }));
    const mockFrom = vi.fn((table: string) => {
      if (table === "notebooks") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: opts.existing ?? null,
                    error: opts.existingError ?? null,
                  }),
              }),
            }),
          }),
          delete: deleteSpy,
        };
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ count: opts.count ?? 0, error: opts.countError ?? null }),
            }),
          }),
        }),
      };
    });
    return { supabase: createMockSupabase(mockFrom), deleteSpy };
  }

  it("deletes an empty notebook", async () => {
    const { supabase, deleteSpy } = buildSupabase({
      existing: { id: "nb-1", name: "Empty" },
      count: 0,
    });

    const result = await deleteNotebook(supabase, "user-1", "nb-1");
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("deleted");
    expect(deleteSpy).toHaveBeenCalled();
  });

  it("returns error when the notebook is not found or not owned", async () => {
    const { supabase, deleteSpy } = buildSupabase({
      existing: null,
      existingError: { message: "not found" },
    });

    const result = await deleteNotebook(supabase, "user-1", "bad-nb");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Notebook not found");
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("refuses to delete a notebook that still has non-trashed notes", async () => {
    const { supabase, deleteSpy } = buildSupabase({
      existing: { id: "nb-1", name: "Full" },
      count: 3,
    });

    const result = await deleteNotebook(supabase, "user-1", "nb-1");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Cannot delete notebook with notes");
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});
