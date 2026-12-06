import { AppState } from "react-native";

const mockSynchronize = jest.fn().mockResolvedValue(undefined);
const mockSupabaseFrom = jest.fn();
const mockSupabaseRpc = jest.fn();
const mockGetSession = jest.fn();

jest.mock("@nozbe/watermelondb/sync", () => ({
  synchronize: (...args: unknown[]) => mockSynchronize(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabase: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
    rpc: (...args: unknown[]) => mockSupabaseRpc(...args),
    auth: { getSession: (...args: unknown[]) => mockGetSession(...args) },
  },
  clientTag: "desktop-macos",
}));

import { CONTENT_QUOTA_EXCEEDED_CODE } from "@drafto/shared";

import {
  ACTIVITY_PING_MAX_WAIT_MS,
  syncDatabase,
  SyncNetworkError,
  resetSyncState,
} from "@/db/sync";

describe("syncDatabase", () => {
  const mockDb = {
    get: () => ({ query: () => ({ fetch: () => Promise.resolve([]) }) }),
  } as unknown as Parameters<typeof syncDatabase>[0];

  beforeEach(() => {
    jest.clearAllMocks();
    // Several tests below swap synchronize()'s implementation; reset it so they
    // don't depend on running in declaration order.
    mockSynchronize.mockReset();
    mockSynchronize.mockResolvedValue(undefined);
    resetSyncState();
  });

  it("calls synchronize with the database", async () => {
    await syncDatabase(mockDb);

    expect(mockSynchronize).toHaveBeenCalledWith(
      expect.objectContaining({
        database: mockDb,
        migrationsEnabledAtVersion: 1,
      }),
    );
  });

  it("returns a remote change count of 0 when nothing was resolved", async () => {
    const result = await syncDatabase(mockDb);
    expect(result.remoteChangeCount).toBe(0);
  });

  describe("remoteChangeCount (the 'updated from another device' notice)", () => {
    type Raw = Record<string, unknown>;
    type Resolution = [table: string, local: Raw, remote: Raw, resolved: Raw];

    // A stored note's content, and the same JSON as a pull hands it back:
    // JSON.stringify of the server's jsonb, whose keys are re-sorted.
    const CONTENT =
      '[{"type":"paragraph","content":[{"type":"text","text":"hi","styles":{}}],"children":[]}]';
    const CONTENT_FROM_JSONB =
      '[{"type":"paragraph","content":[{"text":"hi","type":"text","styles":{}}],"children":[]}]';
    const LOCAL_NOTE: Raw = {
      id: "note-1",
      _status: "synced",
      _changed: "",
      title: "Groceries",
      content: CONTENT,
      notebook_id: "nb-1",
      is_trashed: false,
      updated_at: 1_000,
    };

    /** Runs a sync whose pull hands each record to the conflictResolver. */
    async function countFor(resolutions: Resolution[]): Promise<number> {
      const returned: unknown[] = [];
      mockSynchronize.mockImplementation(async (opts: Record<string, unknown>) => {
        const resolver = opts.conflictResolver as (...args: Resolution) => unknown;
        for (const args of resolutions) returned.push(resolver(...args));
      });
      const { remoteChangeCount } = await syncDatabase(mockDb);
      // Counting never changes the resolution WatermelonDB applies.
      expect(returned).toEqual(resolutions.map(([, , , resolved]) => resolved));
      return remoteChangeCount;
    }

    it("ignores the echo of this device's own push (reordered jsonb, new updated_at)", async () => {
      const echo = { ...LOCAL_NOTE, content: CONTENT_FROM_JSONB, updated_at: 2_000 };
      await expect(countFor([["notes", LOCAL_NOTE, echo, echo]])).resolves.toBe(0);
    });

    it("ignores a dirty local record and the echo of its previous push", async () => {
      // The note was edited again after its last push. WatermelonDB keeps the
      // locally changed column, so the resolved record shows the local text.
      const dirty = {
        ...LOCAL_NOTE,
        _status: "updated",
        _changed: "content",
        content: "[]",
        content_text: "",
      };
      const echo = { ...LOCAL_NOTE, content: CONTENT_FROM_JSONB, updated_at: 2_000 };
      const resolved = {
        ...echo,
        _status: "updated",
        _changed: "content",
        content: "[]",
        content_text: "",
      };
      await expect(countFor([["notes", dirty, echo, resolved]])).resolves.toBe(0);
    });

    it("counts a title changed on another device", async () => {
      const remote = { ...LOCAL_NOTE, title: "Shopping", updated_at: 2_000 };
      await expect(countFor([["notes", LOCAL_NOTE, remote, remote]])).resolves.toBe(1);
    });

    it("re-derives content_text when this device's content wins the conflict", async () => {
      // A bold toggle changes content but not the visible text, so only content is
      // in _changed, and WatermelonDB's resolution took the remote content_text.
      const BOLD =
        '[{"type":"paragraph","content":[{"type":"text","text":"hi","styles":{"bold":true}}],"children":[]}]';
      const dirty = {
        ...LOCAL_NOTE,
        _status: "updated",
        _changed: "content",
        content: BOLD,
        content_text: "hi",
      };
      const remote = {
        ...LOCAL_NOTE,
        content: '[{"type":"text","text":"bye"}]',
        content_text: "bye",
        updated_at: 2_000,
      };
      const resolved = { ...remote, _status: "updated", _changed: "content", content: BOLD };
      let returned: unknown;
      mockSynchronize.mockImplementation(async (opts: Record<string, unknown>) => {
        const resolver = opts.conflictResolver as (...args: Resolution) => unknown;
        returned = resolver("notes", dirty, remote, resolved);
      });
      await syncDatabase(mockDb);
      expect(returned).toEqual({ ...resolved, content_text: "hi" });
    });

    it("keeps the remote content_text when content didn't change locally", async () => {
      const dirty = { ...LOCAL_NOTE, _status: "updated", _changed: "title", title: "Mine" };
      const remote = {
        ...LOCAL_NOTE,
        content: '[{"type":"text","text":"bye"}]',
        content_text: "bye",
        updated_at: 2_000,
      };
      const resolved = { ...remote, _status: "updated", _changed: "title", title: "Mine" };
      let returned: unknown;
      mockSynchronize.mockImplementation(async (opts: Record<string, unknown>) => {
        const resolver = opts.conflictResolver as (...args: Resolution) => unknown;
        returned = resolver("notes", dirty, remote, resolved);
      });
      await syncDatabase(mockDb);
      expect(returned).toBe(resolved);
    });

    it("never counts attachments", async () => {
      const local = { id: "att-1", upload_status: "pending", local_uri: "file:///a.png" };
      const remote = { id: "att-1", upload_status: "uploaded", local_uri: null };
      await expect(countFor([["attachments", local, remote, remote]])).resolves.toBe(0);
    });

    it("counts each visible change in a pull, and only those", async () => {
      const notebook = { id: "nb-1", name: "Work", updated_at: 1_000 };
      const renamed = { ...notebook, name: "Home", updated_at: 2_000 };
      const echo = { ...LOCAL_NOTE, content: CONTENT_FROM_JSONB, updated_at: 2_000 };
      const trashed = { ...LOCAL_NOTE, id: "note-2", is_trashed: true, updated_at: 2_000 };
      await expect(
        countFor([
          ["notebooks", notebook, renamed, renamed],
          ["notes", LOCAL_NOTE, echo, echo],
          ["notes", { ...LOCAL_NOTE, id: "note-2" }, trashed, trashed],
        ]),
      ).resolves.toBe(2);
    });
  });

  it("wraps network errors in SyncNetworkError", async () => {
    mockSynchronize.mockRejectedValue(new Error("Network request failed"));

    await expect(syncDatabase(mockDb)).rejects.toThrow(SyncNetworkError);
  });

  it("re-throws non-network errors as-is", async () => {
    const originalError = new Error("Some database error");
    mockSynchronize.mockRejectedValue(originalError);

    await expect(syncDatabase(mockDb)).rejects.toThrow(originalError);
  });

  describe("network error detection", () => {
    const networkErrorMessages = [
      "Network request failed",
      "network error",
      "Failed to fetch",
      "no internet",
      "internet connection lost",
      "network offline",
      "request timeout",
      "connection timeout",
      "ECONNREFUSED",
      "ENOTFOUND",
      "ETIMEDOUT",
    ];

    for (const msg of networkErrorMessages) {
      it(`detects "${msg}" as a network error`, async () => {
        mockSynchronize.mockRejectedValue(new Error(msg));
        await expect(syncDatabase(mockDb)).rejects.toThrow(SyncNetworkError);
      });
    }

    it("does not treat generic errors as network errors", async () => {
      mockSynchronize.mockRejectedValue(new Error("Pull notebooks failed: invalid JSON"));

      await expect(syncDatabase(mockDb)).rejects.not.toThrow(SyncNetworkError);
    });
  });
});

// Mirror of the content quota suite in apps/mobile/__tests__/db/sync.test.ts.
describe("pushChanges: notes refused for the content quota (ADR 0090)", () => {
  const mockDb = {
    get: () => ({ query: () => ({ fetch: () => Promise.resolve([]) }) }),
  } as unknown as Parameters<typeof syncDatabase>[0];
  type Changes = { created: unknown[]; updated: unknown[]; deleted: string[] };
  type PushChanges = (params: { changes: Record<string, Changes> }) => Promise<unknown>;

  const NO_CHANGES: Changes = { created: [], updated: [], deleted: [] };
  const QUOTA_ERROR = {
    code: "P0001",
    message: CONTENT_QUOTA_EXCEEDED_CODE,
    details: "used_bytes=100 quota_bytes=200 note_bytes=150",
  };
  const note = (id: string) => ({
    id,
    remote_id: id,
    notebook_id: "nb-1",
    user_id: "user-1",
    title: id,
    content: JSON.stringify([{ type: "paragraph" }]),
    is_trashed: false,
    trashed_at: null,
  });
  const attachment = (id: string, noteId: string) => ({
    id,
    remote_id: id,
    note_id: noteId,
    user_id: "user-1",
    file_name: `${id}.png`,
    file_path: `user-1/${noteId}/${id}.png`,
    file_size: 10,
    mime_type: "image/png",
    upload_status: "uploaded",
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSynchronize.mockReset();
    resetSyncState();
  });

  /** Runs one push with <changes>; <server> answers each notes/attachments call. */
  async function push(
    changes: Record<string, Changes>,
    server: {
      noteUpsert?: (rows: unknown) => { error: unknown };
      noteUpdate?: (id: string) => { error: unknown };
    },
  ) {
    const noteUpsert = jest.fn(
      async (rows: unknown) => server.noteUpsert?.(rows) ?? { error: null },
    );
    const attachmentUpsert = jest.fn().mockResolvedValue({ error: null });
    const updatedIds: string[] = [];
    mockSupabaseFrom.mockImplementation((table: string) => ({
      upsert: table === "notes" ? noteUpsert : attachmentUpsert,
      update: () => ({
        eq: async (_col: string, id: string) => {
          updatedIds.push(id);
          return server.noteUpdate?.(id) ?? { error: null };
        },
      }),
      delete: () => ({ in: jest.fn().mockResolvedValue({ error: null }) }),
    }));
    let pushResult: unknown;
    mockSynchronize.mockImplementation(async (opts: { pushChanges: PushChanges }) => {
      pushResult = await opts.pushChanges({
        changes: { notebooks: NO_CHANGES, notes: NO_CHANGES, attachments: NO_CHANGES, ...changes },
      });
    });
    const result = await syncDatabase(mockDb);
    return { result, pushResult, noteUpsert, attachmentUpsert, updatedIds };
  }

  it("pushes new notes one at a time after a refused batch, holding back only the refused ones", async () => {
    const { result, pushResult, noteUpsert, attachmentUpsert } = await push(
      {
        notes: { created: [note("a"), note("b")], updated: [], deleted: [] },
        attachments: {
          created: [attachment("att-a", "a"), attachment("att-b", "b")],
          updated: [],
          deleted: [],
        },
      },
      {
        noteUpsert: (rows) =>
          Array.isArray(rows) || (rows as { id: string }).id === "b"
            ? { error: QUOTA_ERROR }
            : { error: null },
      },
    );

    // The batch, then each row alone.
    expect(noteUpsert).toHaveBeenCalledTimes(3);
    expect(noteUpsert.mock.calls[1][0]).toEqual(expect.objectContaining({ id: "a" }));
    expect(noteUpsert.mock.calls[2][0]).toEqual(expect.objectContaining({ id: "b" }));
    // The refused note's attachment waits for its note; the other goes out.
    expect(attachmentUpsert).toHaveBeenCalledWith([expect.objectContaining({ id: "att-a" })], {
      onConflict: "id",
      ignoreDuplicates: true,
    });
    expect(pushResult).toEqual({
      experimentalRejectedIds: { notes: ["b"], attachments: ["att-b"] },
    });
    expect(result).toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 1,
      contentUsage: { usedBytes: 100, quotaBytes: 200 },
    });
  });

  it("keeps pushing the other edits after a refused one", async () => {
    const { pushResult, updatedIds, result } = await push(
      { notes: { created: [], updated: [note("a"), note("b"), note("c")], deleted: [] } },
      { noteUpdate: (id) => (id === "b" ? { error: QUOTA_ERROR } : { error: null }) },
    );

    expect(updatedIds).toEqual(["a", "b", "c"]);
    expect(pushResult).toEqual({ experimentalRejectedIds: { notes: ["b"], attachments: [] } });
    expect(result.contentQuotaRefused).toBe(1);
  });

  it("returns nothing to reject when every note fits", async () => {
    const { pushResult, noteUpsert, result } = await push(
      { notes: { created: [note("a")], updated: [note("b")], deleted: [] } },
      {},
    );

    expect(noteUpsert).toHaveBeenCalledTimes(1);
    expect(pushResult).toBeUndefined();
    expect(result).toEqual({ remoteChangeCount: 0, contentQuotaRefused: 0, contentUsage: null });
  });

  it("fails the sync as before for any other error", async () => {
    mockSupabaseFrom.mockImplementation(() => ({
      upsert: jest.fn().mockResolvedValue({ error: { message: "permission denied" } }),
    }));
    mockSynchronize.mockImplementation(async (opts: { pushChanges: PushChanges }) => {
      await opts.pushChanges({
        changes: {
          notebooks: NO_CHANGES,
          notes: { created: [note("a")], updated: [], deleted: [] },
          attachments: NO_CHANGES,
        },
      });
    });

    await expect(syncDatabase(mockDb)).rejects.toThrow(
      "Push notes (create) failed: permission denied",
    );
  });

  it("fails the sync when a single-row retry hits another error", async () => {
    await expect(
      push(
        { notes: { created: [note("a"), note("b")], updated: [], deleted: [] } },
        {
          noteUpsert: (rows) =>
            Array.isArray(rows) ? { error: QUOTA_ERROR } : { error: { message: "boom" } },
        },
      ),
    ).rejects.toThrow("Push notes (create) failed: boom");
  });

  it("fails the sync when an edit hits another error", async () => {
    await expect(
      push(
        { notes: { created: [], updated: [note("a")], deleted: [] } },
        { noteUpdate: () => ({ error: { message: "boom" } }) },
      ),
    ).rejects.toThrow("Push note update failed: boom");
  });
});

describe("in-flight sync coalescing + resetSyncState", () => {
  const mockDb = {
    get: () => ({ query: () => ({ fetch: () => Promise.resolve([]) }) }),
  } as unknown as Parameters<typeof syncDatabase>[0];

  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks resets call records but NOT implementations, so an earlier
    // suite's persistent mockRejectedValue would leak in; restore the resolve
    // default explicitly. Also leave the module-level latch clean between tests.
    mockSynchronize.mockReset();
    mockSynchronize.mockResolvedValue(undefined);
    resetSyncState();
  });

  it("coalesces concurrent callers onto a single synchronize() run", async () => {
    let release!: () => void;
    mockSynchronize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = () => resolve(undefined))),
    );

    const p1 = syncDatabase(mockDb);
    const p2 = syncDatabase(mockDb);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(mockSynchronize).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2); // same SyncResult — second caller awaited the first run
  });

  it("starts a fresh synchronize() once the previous run has settled", async () => {
    await syncDatabase(mockDb);
    await syncDatabase(mockDb);
    expect(mockSynchronize).toHaveBeenCalledTimes(2);
  });

  it("clears the latch after a failed sync so a later call retries", async () => {
    mockSynchronize.mockRejectedValueOnce(new Error("Some database error"));
    await expect(syncDatabase(mockDb)).rejects.toThrow();

    await expect(syncDatabase(mockDb)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
    expect(mockSynchronize).toHaveBeenCalledTimes(2);
  });

  it("resetSyncState stops the next caller coalescing onto a stale in-flight sync", async () => {
    let releaseStale!: () => void;
    mockSynchronize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (releaseStale = () => resolve(undefined))),
    );

    const stale = syncDatabase(mockDb); // in-flight, not yet settled
    resetSyncState(); // sign-out invalidates it

    const fresh = await syncDatabase(mockDb); // must run its own synchronize()
    expect(mockSynchronize).toHaveBeenCalledTimes(2);
    expect(fresh).toEqual({ remoteChangeCount: 0, contentQuotaRefused: 0, contentUsage: null });

    // The stale sync settling afterwards must not clobber the (now clear) latch:
    // a subsequent call still starts its own run.
    releaseStale();
    await stale;
    await syncDatabase(mockDb);
    expect(mockSynchronize).toHaveBeenCalledTimes(3);
  });
});

describe("pullChanges guards against an empty RLS result", () => {
  type SyncTable = "notebooks" | "notes" | "attachments";
  type LocalRow = { id: string; remoteId: string; _status: string };
  type PullResult = {
    changes: Record<SyncTable, { created: unknown[]; updated: unknown[]; deleted: string[] }>;
    timestamp: number;
  };
  type PullChanges = (params: { lastPulledAt?: number | null }) => Promise<PullResult>;

  const SESSION = { access_token: "token", user: { id: "user-1" } };

  /**
   * Fake local records per table, shaped the way detectServerDeletions reads
   * them (a plain `_status` field). Real WatermelonDB models expose sync state
   * only as `syncStatus` / `_raw._status`, so detection is inert in the app
   * today; see the note on detectServerDeletions in src/db/sync.ts.
   */
  function makeDb(rows: Partial<Record<SyncTable, unknown[]>>) {
    return {
      get: (table: SyncTable) => ({
        query: () => ({ fetch: () => Promise.resolve(rows[table] ?? []) }),
      }),
    } as unknown as Parameters<typeof syncDatabase>[0];
  }

  function synced(id: string, remoteId = id): LocalRow {
    return { id, remoteId, _status: "synced" };
  }

  /** Every `select()` the pull made, as `<table>:<columns>`. */
  let selects: string[] = [];

  /**
   * Answers `select("id")` (deletion detection) with the given server IDs and
   * the incremental `select("*")...gt()` pull with no changed rows.
   */
  function mockServerIds(ids: Partial<Record<SyncTable, string[]>>) {
    mockSupabaseFrom.mockImplementation((table: SyncTable) => ({
      select: (columns: string) => {
        selects.push(`${table}:${columns}`);
        const data = columns === "id" ? (ids[table] ?? []).map((id) => ({ id })) : [];
        const result = Promise.resolve({ data, error: null });
        return Object.assign(result, { gt: () => result });
      },
    }));
  }

  /**
   * Runs syncDatabase with synchronize() driving one pull (incremental unless
   * told otherwise), and returns that pull's result. A real first sync passes
   * `lastPulledAt: null` — WatermelonDB's getLastPulledAt returns null, not
   * undefined, when nothing has been pulled yet.
   */
  async function pull(
    db: Parameters<typeof syncDatabase>[0],
    { lastPulledAt }: { lastPulledAt?: number | null } = { lastPulledAt: 1000 },
  ): Promise<PullResult> {
    let result: PullResult | undefined;
    mockSynchronize.mockImplementation(async (opts: { pullChanges: PullChanges }) => {
      result = await opts.pullChanges({ lastPulledAt });
    });
    await syncDatabase(db);
    if (!result) throw new Error("pullChanges was not called");
    return result;
  }

  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSynchronize.mockReset();
    resetSyncState();
    selects = [];
    mockGetSession.mockResolvedValue({ data: { session: SESSION }, error: null });
    mockSupabaseRpc.mockResolvedValue({ data: "2025-06-10T00:00:00.000Z", error: null });
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe("session gate", () => {
    it("aborts an incremental pull with no session before querying the server", async () => {
      mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
      mockServerIds({});

      const error = await pull(makeDb({ notebooks: [synced("nb-1")] })).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Sync aborted: no authenticated session");
      expect(error).not.toBeInstanceOf(SyncNetworkError);
      expect(mockSupabaseFrom).not.toHaveBeenCalled();
      expect(mockSupabaseRpc).not.toHaveBeenCalled();
    });

    it("aborts a first pull with no session too", async () => {
      mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
      mockServerIds({});

      await expect(pull(makeDb({}), { lastPulledAt: null })).rejects.toThrow(
        "Sync aborted: no authenticated session",
      );
      expect(mockSupabaseFrom).not.toHaveBeenCalled();
    });

    it("keeps a network failure in getSession() retryable", async () => {
      mockGetSession.mockResolvedValue({
        data: { session: null },
        error: { message: "Failed to fetch" },
      });
      mockServerIds({});

      const error = await pull(makeDb({})).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SyncNetworkError);
      expect((error as Error).message).toContain("Failed to fetch");
      expect(mockSupabaseFrom).not.toHaveBeenCalled();
    });

    it("keeps a rejected getSession() network call retryable", async () => {
      mockGetSession.mockRejectedValue(new Error("Network request failed"));
      mockServerIds({});

      await expect(pull(makeDb({}))).rejects.toThrow(SyncNetworkError);
      expect(mockSupabaseFrom).not.toHaveBeenCalled();
    });

    it("treats a non-network getSession() error as a hard failure", async () => {
      mockGetSession.mockResolvedValue({
        data: { session: null },
        error: { message: "Invalid Refresh Token: Refresh Token Not Found" },
      });
      mockServerIds({});

      const error = await pull(makeDb({})).catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(SyncNetworkError);
      expect((error as Error).message).toBe(
        "Sync aborted: session check failed: Invalid Refresh Token: Refresh Token Not Found",
      );
    });

    it("pulls normally when a session exists", async () => {
      mockServerIds({ notebooks: ["nb-1"] });

      const result = await pull(makeDb({ notebooks: [synced("nb-1")] }));

      expect(mockGetSession).toHaveBeenCalledTimes(1);
      expect(mockSupabaseFrom).toHaveBeenCalledWith("notebooks");
      expect(result.changes.notebooks.deleted).toEqual([]);
    });
  });

  describe("deletion detection", () => {
    it("flags nothing when every server ID set is empty but local synced rows exist", async () => {
      mockServerIds({});

      const result = await pull(
        makeDb({
          notebooks: [synced("nb-1"), synced("nb-2")],
          notes: [synced("n-1")],
          attachments: [{ ...synced("att-1"), uploadStatus: "uploaded" }],
        }),
      );

      expect(result.changes.notebooks.deleted).toEqual([]);
      expect(result.changes.notes.deleted).toEqual([]);
      expect(result.changes.attachments.deleted).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("skipping deletion detection for notebooks"),
      );
    });

    it("skips only the table whose server ID set is empty", async () => {
      mockServerIds({ notes: ["n-1"] });

      const result = await pull(
        makeDb({ notebooks: [synced("nb-1")], notes: [synced("n-1"), synced("n-2")] }),
      );

      expect(result.changes.notebooks.deleted).toEqual([]);
      expect(result.changes.notes.deleted).toEqual(["n-2"]);
      expect(result.changes.attachments.deleted).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("skipping deletion detection for notebooks"),
      );
    });

    it("still flags a synced record the server no longer has", async () => {
      mockServerIds({ notebooks: ["nb-1"] });

      const result = await pull(
        makeDb({
          notebooks: [
            synced("nb-1"),
            synced("nb-2"),
            { id: "nb-3", remoteId: "nb-3", _status: "created" },
          ],
        }),
      );

      expect(result.changes.notebooks.deleted).toEqual(["nb-2"]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("matches local records to the server by remoteId, falling back to the local id", async () => {
      mockServerIds({ notes: ["remote-1", "n-2"] });

      const result = await pull(
        makeDb({
          notes: [synced("local-1", "remote-1"), synced("n-2", ""), synced("local-3", "remote-3")],
        }),
      );

      expect(result.changes.notes.deleted).toEqual(["local-3"]);
    });

    it("flags only an uploaded attachment, never one whose row hasn't reached the server", async () => {
      // synchronize() marks every pushed local change synced, including the
      // attachments pushAttachmentChanges filters out, so a pending, failed or
      // quota_exceeded record (#794) is synced with no server row behind it.
      mockServerIds({ attachments: ["att-1"] });
      const attachment = (id: string, uploadStatus: string) => ({ ...synced(id), uploadStatus });

      const result = await pull(
        makeDb({
          attachments: [
            attachment("att-1", "uploaded"),
            attachment("att-2", "uploaded"),
            attachment("att-3", "pending"),
            attachment("att-4", "failed"),
            attachment("att-5", "quota_exceeded"),
          ],
        }),
      );

      expect(result.changes.attachments.deleted).toEqual(["att-2"]);
    });

    it("does not warn about an empty attachments table when no local attachment has uploaded", async () => {
      mockServerIds({});

      const result = await pull(
        makeDb({ attachments: [{ ...synced("att-1"), uploadStatus: "quota_exceeded" }] }),
      );

      expect(result.changes.attachments.deleted).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("does not warn when an empty server table matches an empty local table", async () => {
      mockServerIds({});

      const result = await pull(
        makeDb({ notebooks: [{ id: "nb-new", remoteId: "nb-new", _status: "created" }] }),
      );

      expect(result.changes.notebooks.deleted).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([null, undefined])(
      "skips deletion detection on a first pull (lastPulledAt: %p)",
      async (lastPulledAt) => {
        // WatermelonDB passes null when it has never pulled. A first pull makes
        // none of the three ID queries and never reads the local tables, so the
        // synced nb-2 the server doesn't list is not flagged.
        mockServerIds({ notebooks: ["nb-1"] });
        const db = makeDb({ notebooks: [synced("nb-1"), synced("nb-2")] });
        const getSpy = jest.spyOn(db, "get");

        const result = await pull(db, { lastPulledAt });

        expect(selects.filter((select) => select.endsWith(":id"))).toEqual([]);
        expect(selects.sort()).toEqual(["attachments:*", "notebooks:*", "notes:*"]);
        expect(getSpy).not.toHaveBeenCalled();
        expect(result.changes.notebooks.deleted).toEqual([]);
      },
    );

    it("leaves real WatermelonDB records alone until detection is deliberately switched on", async () => {
      // Pins the dormant behaviour documented on detectServerDeletions: models
      // carry `syncStatus` / `_raw._status`, not `_status`, so nothing is flagged.
      // Reading `syncStatus` must wait until fetchAllIds pages past max_rows.
      mockServerIds({ notebooks: ["nb-1"] });
      const modelShaped = (id: string) => ({
        id,
        remoteId: id,
        syncStatus: "synced",
        _raw: { id, _status: "synced" },
      });

      const result = await pull(makeDb({ notebooks: [modelShaped("nb-1"), modelShaped("nb-2")] }));

      expect(result.changes.notebooks.deleted).toEqual([]);
    });
  });
});

describe("SyncNetworkError", () => {
  it("has correct name", () => {
    const err = new SyncNetworkError(new Error("test"));
    expect(err.name).toBe("SyncNetworkError");
  });

  it("preserves the original cause", () => {
    const cause = new Error("original");
    const err = new SyncNetworkError(cause);
    expect(err.syncCause).toBe(cause);
    expect(err.message).toBe("original");
  });

  it("handles non-Error causes", () => {
    const err = new SyncNetworkError("string cause");
    expect(err.message).toBe("Network error during sync");
    expect(err.syncCause).toBe("string cause");
  });
});

// Mirror of apps/mobile/__tests__/db/sync.test.ts's activity ping suite, minus
// the mobile tags.
describe("activity ping after a successful sync (ADR-0088)", () => {
  const TODAY = "2026-11-13";
  const TOMORROW = "2026-11-14";

  /** A database whose WatermelonDB localStorage keeps JSON in memory. */
  function makeDb() {
    const store = new Map<string, string>();
    return {
      get: () => ({ query: () => ({ fetch: () => Promise.resolve([]) }) }),
      localStorage: {
        get: async (key: string): Promise<unknown> => {
          const json = store.get(key);
          return json === undefined ? undefined : JSON.parse(json);
        },
        set: async (key: string, value: unknown): Promise<void> => {
          store.set(key, JSON.stringify(value));
        },
      },
    } as unknown as Parameters<typeof syncDatabase>[0];
  }

  /** The record_activity calls made so far (get_server_time is the other RPC). */
  function pings(): unknown[][] {
    return mockSupabaseRpc.mock.calls.filter(([fn]) => fn === "record_activity");
  }

  function ping(days: string[]): unknown[] {
    return ["record_activity", { p_days: days, p_client: "desktop-macos" }];
  }

  let warnSpy: jest.SpyInstance;
  // The preset's AppState mock, put back after each test.
  const appStateBefore = AppState.currentState;

  beforeEach(() => {
    // Fake only Date, so "today" is fixed while promises and timers run as usual.
    jest.useFakeTimers({
      now: new Date(`${TODAY}T10:00:00.000Z`),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    jest.clearAllMocks();
    mockSynchronize.mockReset();
    mockSynchronize.mockResolvedValue(undefined);
    mockSupabaseRpc.mockReset();
    mockSupabaseRpc.mockResolvedValue({ data: null, error: null });
    resetSyncState();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    // The user has the app in front unless a test says otherwise.
    AppState.currentState = "active";
  });

  afterEach(() => {
    jest.useRealTimers();
    warnSpy.mockRestore();
    AppState.currentState = appStateBefore;
  });

  it("records today as desktop-macos once synchronize() has succeeded", async () => {
    await expect(syncDatabase(makeDb())).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    expect(pings()).toEqual([ping([TODAY])]);
    expect(mockSupabaseRpc.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockSynchronize.mock.invocationCallOrder[0],
    );
  });

  it("sends nothing while syncs fail, then every queued day with the next one that succeeds", async () => {
    const db = makeDb();
    mockSynchronize.mockRejectedValueOnce(new Error("Network request failed"));
    await expect(syncDatabase(db)).rejects.toThrow(SyncNetworkError);

    jest.setSystemTime(new Date(`${TOMORROW}T08:00:00.000Z`));
    const original = new Error("Some database error");
    mockSynchronize.mockRejectedValueOnce(original);
    await expect(syncDatabase(db)).rejects.toBe(original);
    expect(pings()).toEqual([]);

    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
    expect(pings()).toEqual([ping([TODAY, TOMORROW])]);
  });

  it("doesn't fail the sync when the ping fails, and the next sync sends it again", async () => {
    const db = makeDb();
    mockSupabaseRpc.mockResolvedValueOnce({ data: null, error: { message: "permission denied" } });
    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    mockSupabaseRpc.mockRejectedValueOnce(new Error("Network request failed"));
    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    await syncDatabase(db);
    await syncDatabase(db);
    expect(pings()).toEqual([ping([TODAY]), ping([TODAY]), ping([TODAY])]);
  });

  it.each(["background", "inactive", "unknown"] as const)(
    "marks no day for a sync started while the app is %s",
    async (state) => {
      // A reconnect or retry sync while the app sits behind other windows, or
      // (macOS) keeps running with its window closed: nobody opened Drafto.
      AppState.currentState = state;
      const db = makeDb();
      await expect(syncDatabase(db)).resolves.toEqual({
        remoteChangeCount: 0,
        contentQuotaRefused: 0,
        contentUsage: null,
      });
      expect(pings()).toEqual([]);

      AppState.currentState = "active";
      await syncDatabase(db);
      expect(pings()).toEqual([ping([TODAY])]);
    },
  );

  it("sends days queued in front with a sync that runs in the background", async () => {
    const db = makeDb();
    mockSynchronize.mockRejectedValueOnce(new Error("Network request failed"));
    await expect(syncDatabase(db)).rejects.toThrow(SyncNetworkError);

    // The network comes back after the user has switched away.
    AppState.currentState = "background";
    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
    expect(pings()).toEqual([ping([TODAY])]);
  });

  it("pings once a day, and again on the next UTC day", async () => {
    const db = makeDb();
    await syncDatabase(db);
    await syncDatabase(db);
    expect(pings()).toEqual([ping([TODAY])]);

    jest.setSystemTime(new Date(`${TOMORROW}T00:05:00.000Z`));
    await syncDatabase(db);
    expect(pings()).toEqual([ping([TODAY]), ping([TOMORROW])]);
  });

  it("returns without waiting for a ping that never answers, and keeps its days", async () => {
    // Fake setTimeout too, so the wait limit passes at once.
    jest.useFakeTimers({
      now: new Date(`${TODAY}T10:00:00.000Z`),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
      ],
    });
    const db = makeDb();
    mockSupabaseRpc.mockImplementationOnce(() => new Promise(() => {}));

    const first = syncDatabase(db);
    await jest.advanceTimersByTimeAsync(ACTIVITY_PING_MAX_WAIT_MS);
    await expect(first).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    // The latch is free, so the next sync runs its own synchronize(), and the
    // unanswered day is still queued, so it goes again.
    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
    expect(mockSynchronize).toHaveBeenCalledTimes(2);
    expect(pings()).toEqual([ping([TODAY]), ping([TODAY])]);
  });

  it("makes one synchronize() and one ping for coalesced concurrent callers", async () => {
    const db = makeDb();
    let release!: () => void;
    mockSynchronize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = () => resolve(undefined))),
    );

    const p1 = syncDatabase(db);
    const p2 = syncDatabase(db);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe(r2);
    expect(mockSynchronize).toHaveBeenCalledTimes(1);
    expect(pings()).toEqual([ping([TODAY])]);
  });

  it("frees the latch once synchronize() resolves, so a caller arriving during the ping syncs on its own", async () => {
    const db = makeDb();
    let release!: () => void;
    let called!: () => void;
    const rpcCalled = new Promise<void>((resolve) => (called = resolve));
    mockSupabaseRpc.mockImplementationOnce(() => {
      called();
      return new Promise((resolve) => (release = () => resolve({ data: null, error: null })));
    });

    const first = syncDatabase(db);
    await rpcCalled;
    // Sign-out's final sync, or a follow-up pass for an edit made after the
    // first push: it must push again, not join a sync whose push is done.
    await expect(syncDatabase(db)).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
    expect(mockSynchronize).toHaveBeenCalledTimes(2);

    release();
    await expect(first).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });
  });

  it("sends no ping for a sync that resetSyncState superseded", async () => {
    const db = makeDb();
    let release!: () => void;
    mockSynchronize.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = () => resolve(undefined))),
    );

    const stale = syncDatabase(db);
    resetSyncState();
    release();
    await expect(stale).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    expect(pings()).toEqual([]);
  });

  it("sends no ping when resetSyncState runs after synchronize() but before today's mark settles", async () => {
    const db = makeDb();
    // A failed sync leaves today queued for the user who is about to sign out.
    mockSynchronize.mockRejectedValueOnce(new Error("Network request failed"));
    await expect(syncDatabase(db)).rejects.toThrow(SyncNetworkError);
    await new Promise<void>((resolve) => setImmediate(() => resolve()));

    // The next sync's mark is held on its storage read.
    const storage = (db as unknown as { localStorage: { get(key: string): Promise<unknown> } })
      .localStorage;
    const read = storage.get.bind(storage);
    let releaseMark!: () => void;
    storage.get = (key) => {
      storage.get = read;
      return new Promise((resolve) => (releaseMark = () => resolve(read(key))));
    };

    const stale = syncDatabase(db);
    // Let synchronize() resolve, so the sync is already waiting on its mark.
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    expect(mockSynchronize).toHaveBeenCalledTimes(2);
    resetSyncState(); // sign-out
    releaseMark();
    await expect(stale).resolves.toEqual({
      remoteChangeCount: 0,
      contentQuotaRefused: 0,
      contentUsage: null,
    });

    expect(pings()).toEqual([]);
  });
});
