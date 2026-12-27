import React from "react";
import { AppState } from "react-native";
import type { AppStateStatus, NativeEventSubscription } from "react-native";
import { hasUnsyncedChanges } from "@nozbe/watermelondb/sync";
import NetInfo from "@react-native-community/netinfo";
import { renderHook, act, waitFor } from "@testing-library/react-native";

import { database } from "@/db";
import { backfillNoteContentText } from "@/db/backfill-content-text";
import { syncDatabase, SyncNetworkError } from "@/db/sync";
import { Alert } from "react-native";
import {
  DEFAULT_CONTENT_QUOTA_BYTES,
  contentFullMessage,
  storageFullMessage,
  utcDay,
} from "@drafto/shared";

import {
  processPendingUploads,
  cleanupOrphanedFiles,
  ensureLocalIdentity,
  fetchStorageUsage,
} from "@/lib/data";
import type { UploadResult } from "@/lib/data";
import { nativeTranslator } from "@drafto/shared/i18n/native";
import { LanguageProvider, useLanguage } from "@/providers/language-provider";
import { resetStorageFullAlert } from "@/lib/storage-full-alert";
import { useAuth } from "@/providers/auth-provider";
import {
  AUTO_SYNC_DEBOUNCE_MS,
  DatabaseProvider,
  PENDING_REFRESH_DEBOUNCE_MS,
  STORAGE_FULL_USAGE_TIMEOUT_MS,
  useDatabase,
} from "@/providers/database-provider";

jest.mock("@nozbe/watermelondb", () => ({
  Q: { where: jest.fn(), notEq: jest.fn() },
}));

jest.mock("@nozbe/watermelondb/sync", () => ({
  hasUnsyncedChanges: jest.fn().mockResolvedValue(false),
}));

// Subscribers to database.withChangesForTables(), so a test can emit the
// changes a local write (or a sync's own writes) would produce.
const mockChangeListeners: ((changes: unknown[] | null) => void)[] = [];
// What the pending count reads, per table: unpushed records (fetchCount) and
// local deletions (the adapter's deleted IDs, which queries leave out).
const mockDirtyCounts = new Map<string, number>();
const mockDeletedIds = new Map<string, string[]>();
// WatermelonDB's localStorage, where markAppOpened queues activity days (ADR-0088).
const mockLocalStorage = new Map<string, unknown>();

jest.mock("@/db", () => ({
  database: {
    localStorage: {
      get: async (key: string) => mockLocalStorage.get(key),
      set: async (key: string, value: unknown) => {
        mockLocalStorage.set(key, value);
      },
    },
    get: jest.fn((table: string) => ({
      query: jest.fn(() => ({
        fetchCount: jest.fn(async () => mockDirtyCounts.get(table) ?? 0),
      })),
    })),
    adapter: {
      getDeletedRecords: jest.fn(async (table: string) => mockDeletedIds.get(table) ?? []),
    },
    withChangesForTables: jest.fn(() => ({
      subscribe: (listener: (changes: unknown[] | null) => void) => {
        mockChangeListeners.push(listener);
        return {
          unsubscribe: () => {
            mockChangeListeners.splice(mockChangeListeners.indexOf(listener), 1);
          },
        };
      },
    })),
  },
}));

jest.mock("@/db/sync", () => {
  class SyncNetworkError extends Error {}
  return { syncDatabase: jest.fn(), SyncNetworkError };
});

jest.mock("@/db/backfill-content-text", () => ({
  backfillNoteContentText: jest.fn(() => Promise.resolve(0)),
}));

jest.mock("@/lib/data", () => ({
  processPendingUploads: jest.fn(),
  cleanupOrphanedFiles: jest.fn(),
  ensureLocalIdentity: jest.fn(),
  fetchStorageUsage: jest.fn().mockResolvedValue(null),
  prefetchAttachmentImages: jest.fn().mockResolvedValue({ downloaded: 0 }),
}));

jest.mock("@/lib/performance", () => ({
  measureAsync: jest.fn((_label: string, work: () => unknown) => work()),
}));

jest.mock("@/providers/auth-provider", () => ({
  useAuth: jest.fn(),
}));

const mockSyncDatabase = syncDatabase as jest.Mock;
const mockProcessPendingUploads = processPendingUploads as jest.Mock;
const mockFetchStorageUsage = fetchStorageUsage as jest.Mock;
const NO_UPLOADS: UploadResult = { uploaded: 0, storageFull: 0 };
const mockCleanupOrphanedFiles = cleanupOrphanedFiles as jest.Mock;
const mockEnsureLocalIdentity = ensureLocalIdentity as jest.Mock;
const mockUseAuth = useAuth as jest.Mock;

function wrapper({ children }: { children: React.ReactNode }) {
  return <DatabaseProvider>{children}</DatabaseProvider>;
}

const TEST_USER = { id: "user-123" };

/** Lets the guard's `.then` chain settle without asserting anything happened. */
async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("DatabaseProvider cross-account sync guard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
  });

  it("runs the identity guard before the first sync", async () => {
    renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());

    expect(mockEnsureLocalIdentity).toHaveBeenCalledWith("user-123");
    expect(mockEnsureLocalIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      mockSyncDatabase.mock.invocationCallOrder[0],
    );
  });

  it("does not sync when the guard reports unsafe", async () => {
    mockEnsureLocalIdentity.mockResolvedValue("unsafe");
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockEnsureLocalIdentity).toHaveBeenCalled());
    await flushEffects();

    expect(mockSyncDatabase).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("parks the context-exposed sync() while the guard reports unsafe", async () => {
    // Regression: the guard used to gate only the periodic / foreground /
    // reconnect triggers. The sync() on the context is what the UI drives —
    // the manual sync button and the attachment picker — so leaving it ungated
    // let the UI push the previous user's rows under this session.
    mockEnsureLocalIdentity.mockResolvedValue("unsafe");
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockEnsureLocalIdentity).toHaveBeenCalled());
    await flushEffects();

    await act(async () => {
      await result.current.sync();
    });

    expect(mockSyncDatabase).not.toHaveBeenCalled();
    expect(mockProcessPendingUploads).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("parks a UI-triggered sync fired while the guard is still resolving", async () => {
    // The window is interactive before ensureLocalIdentity settles.
    let resolveGuard: (status: string) => void = () => {};
    mockEnsureLocalIdentity.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveGuard = resolve;
      }),
    );

    const { result } = renderHook(() => useDatabase(), { wrapper });

    await act(async () => {
      await result.current.sync();
    });
    expect(mockSyncDatabase).not.toHaveBeenCalled();

    await act(async () => {
      resolveGuard("ready");
    });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());
  });

  it("runs the context-exposed sync() once the guard reports ready", async () => {
    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());
    mockSyncDatabase.mockClear();

    await act(async () => {
      await result.current.sync();
    });

    expect(mockSyncDatabase).toHaveBeenCalled();
  });

  it("does not run the guard or sync when no user is signed in", async () => {
    mockUseAuth.mockReturnValue({ user: null, isApproved: false });

    const { result } = renderHook(() => useDatabase(), { wrapper });

    await flushEffects();

    await act(async () => {
      await result.current.sync();
    });

    expect(mockEnsureLocalIdentity).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();
  });
});

describe("DatabaseProvider approval gating", () => {
  const mockHasUnsyncedChanges = hasUnsyncedChanges as jest.Mock;
  const mockNetInfoAddEventListener = NetInfo.addEventListener as jest.Mock;
  // Already a jest.fn from the react-native jest preset, shared by every test in
  // this file. jest.spyOn would hand back that same mock and mockRestore() would
  // wipe its implementation, so save and re-apply the preset's instead.
  const mockAppStateAddEventListener = AppState.addEventListener as unknown as jest.Mock;
  let presetAppStateImpl: ReturnType<jest.Mock["getMockImplementation"]>;
  let appStateListener: ((state: AppStateStatus) => void) | undefined;
  let netInfoListener: ((state: { isConnected: boolean | null }) => void) | undefined;

  function signInAs(isApproved: boolean) {
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved });
  }

  /** Fires every trigger other than the initial-login sync: periodic, foreground, reconnect. */
  async function fireBackgroundTriggers(): Promise<void> {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    await act(async () => {
      appStateListener?.("active");
      netInfoListener?.({ isConnected: false });
      netInfoListener?.({ isConnected: true });
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    signInAs(false);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    // Pending changes exist, so the periodic tick would sync if it were allowed to.
    mockHasUnsyncedChanges.mockResolvedValue(true);
    appStateListener = undefined;
    netInfoListener = undefined;
    presetAppStateImpl = mockAppStateAddEventListener.getMockImplementation();
    mockAppStateAddEventListener.mockImplementation(
      (_type: string, listener: (state: AppStateStatus) => void): NativeEventSubscription => {
        appStateListener = listener;
        return { remove: jest.fn() } as unknown as NativeEventSubscription;
      },
    );
    mockNetInfoAddEventListener.mockImplementation(
      (listener: (state: { isConnected: boolean | null }) => void) => {
        netInfoListener = listener;
        return jest.fn();
      },
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    mockAppStateAddEventListener.mockImplementation(
      presetAppStateImpl ?? (() => ({ remove: jest.fn() })),
    );
    mockHasUnsyncedChanges.mockResolvedValue(false);
    mockNetInfoAddEventListener.mockImplementation(() => jest.fn());
  });

  it("does not run the identity guard or sync for a signed-in but unapproved user", async () => {
    const { result } = renderHook(() => useDatabase(), { wrapper });

    await flushEffects();
    await act(async () => {
      await result.current.sync();
    });

    expect(mockEnsureLocalIdentity).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();
  });

  it("keeps the periodic, foreground and reconnect triggers parked while unapproved", async () => {
    jest.useFakeTimers();
    renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    await fireBackgroundTriggers();

    expect(appStateListener).toBeDefined();
    expect(netInfoListener).toBeDefined();
    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();
  });

  it("runs the identity guard and the initial sync once approval arrives", async () => {
    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await flushEffects();
    expect(mockSyncDatabase).not.toHaveBeenCalled();

    signInAs(true);
    rerender(undefined);

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));
    expect(mockEnsureLocalIdentity).toHaveBeenCalledWith("user-123");
  });

  it("stops every trigger once approval is lost", async () => {
    jest.useFakeTimers();
    signInAs(true);
    const { result, rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    signInAs(false);
    rerender(undefined);
    await flushEffects();
    await fireBackgroundTriggers();
    await act(async () => {
      await result.current.sync();
    });

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("never syncs from a pending network retry once the user has signed out", async () => {
    jest.useFakeTimers();
    signInAs(true);
    mockSyncDatabase.mockRejectedValueOnce(new SyncNetworkError("Network request failed"));
    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));
    // The failed sync has finished handling its error, so the retry is scheduled.
    await waitFor(() => expect(mockHasUnsyncedChanges).toHaveBeenCalled());

    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("never syncs from a retry scheduled by a sync that fails after sign-out", async () => {
    // The sync is still in flight when the user signs out, so the effect cleanup
    // that clears pending retries has already run when it fails. Its session
    // has ended, so it schedules no retry at all; and a retry that did fire
    // would still not run (identityReadyRef and canSyncRef both stop it).
    jest.useFakeTimers();
    signInAs(true);
    let failSync: (error: Error) => void = () => {};
    mockSyncDatabase.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failSync = reject;
      }),
    );
    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await act(async () => {
      failSync(new SyncNetworkError("Network request failed"));
      await Promise.resolve();
    });
    await flushEffects();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("still retries a network failure while the user stays signed in and approved", async () => {
    jest.useFakeTimers();
    signInAs(true);
    mockSyncDatabase.mockRejectedValueOnce(new SyncNetworkError("Network request failed"));
    renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockHasUnsyncedChanges).toHaveBeenCalled());

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });

    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
  });
});

describe("DatabaseProvider sync scheduling (ADR-0048)", () => {
  const mockHasUnsyncedChanges = hasUnsyncedChanges as jest.Mock;
  const mockNetInfoAddEventListener = NetInfo.addEventListener as jest.Mock;
  let netInfoListener: ((state: { isConnected: boolean | null }) => void) | undefined;

  type Change = { table: string; type: string; syncStatus: string };
  /** What a user's write produces: a record that still has to be pushed. */
  const LOCAL_EDIT: Change[] = [{ table: "notes", type: "updated", syncStatus: "updated" }];
  /** What a sync's own writes produce (pulled records, markAsSynced). */
  const SYNC_WRITE: Change[] = [{ table: "notes", type: "updated", syncStatus: "synced" }];
  /** The upload queue recording an attachment's upload status. */
  const UPLOAD_STATUS: Change[] = [
    { table: "attachments", type: "updated", syncStatus: "updated" },
  ];
  /** What a local deletion (markAsDeleted) produces. */
  const LOCAL_DELETE: Change[] = [{ table: "notes", type: "destroyed", syncStatus: "deleted" }];

  function emitChanges(changes: Change[] | null): void {
    const payload =
      changes &&
      changes.map(({ table, type, syncStatus }) => ({ type, record: { table, syncStatus } }));
    for (const listener of [...mockChangeListeners]) listener(payload);
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  }

  /** Waits for the login sync to finish completely. */
  async function settleInitialSync(result: {
    current: ReturnType<typeof useDatabase>;
  }): Promise<void> {
    await waitFor(() => expect(result.current.lastSyncedAt).not.toBeNull());
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
  }

  /** Whether anything is left to push, as the pending checks would see it. */
  function hasUnpushedRecords(): boolean {
    return (
      [...mockDirtyCounts.values()].some((count) => count > 0) ||
      [...mockDeletedIds.values()].some((ids) => ids.length > 0)
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    mockHasUnsyncedChanges.mockResolvedValue(false);
    mockDirtyCounts.clear();
    mockDeletedIds.clear();
    netInfoListener = undefined;
    mockNetInfoAddEventListener.mockImplementation(
      (listener: (state: { isConnected: boolean | null }) => void) => {
        netInfoListener = listener;
        return jest.fn();
      },
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    mockHasUnsyncedChanges.mockResolvedValue(false);
    mockNetInfoAddEventListener.mockImplementation(() => jest.fn());
  });

  it("joins a running sync, then runs one more pass", async () => {
    const first = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    // Previously dropped (it returned at once while a sync ran).
    const joined = result.current.sync();
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
    // The caller's write missed the running pass, so it is still pending.
    mockHasUnsyncedChanges.mockResolvedValueOnce(true);

    await act(async () => {
      first.resolve({ remoteChangeCount: 0 });
      await joined;
    });
    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
    expect(result.current.isSyncing).toBe(false);
  });

  it("joins a running sync without another pass when nothing is left to push", async () => {
    const first = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    const joined = result.current.sync();
    await act(async () => {
      first.resolve({ remoteChangeCount: 0 });
      await joined;
    });

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("runs one more pass after an upload, so the attachment's status is pushed", async () => {
    // Uploads run after synchronize() on desktop, so the uploaded attachment
    // is dirty again until the next pass pushes it.
    mockProcessPendingUploads
      .mockResolvedValueOnce({ uploaded: 1, storageFull: 0 })
      .mockResolvedValue(NO_UPLOADS);
    mockHasUnsyncedChanges.mockResolvedValueOnce(true);
    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    await settleInitialSync(result);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
    expect(result.current.hasPendingChanges).toBe(false);
  });

  it("pushes an edit that landed after the running pass checked for pending changes", async () => {
    jest.useFakeTimers();
    const first = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    act(() => emitChanges(LOCAL_EDIT));
    // The pass reports nothing pending, so the run ends without a follow-up...
    await act(async () => {
      first.resolve({ remoteChangeCount: 0 });
    });
    await settleInitialSync(result);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);

    // ...but the edit still goes out after the debounce.
    mockHasUnsyncedChanges.mockResolvedValue(true);
    await advance(AUTO_SYNC_DEBOUNCE_MS);
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
  });

  it("starts a new user's sync fresh instead of joining the previous user's", async () => {
    const stale = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(stale.promise);
    const { result, rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    // User A signs out while their sync is still running; user B signs in.
    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await flushEffects();
    mockUseAuth.mockReturnValue({ user: { id: "user-456" }, isApproved: true });
    rerender(undefined);

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.lastSyncedAt).not.toBeNull());

    // A's sync failing afterwards reports nothing into B's session.
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      stale.reject(new Error("Push notes failed"));
    });
    await flushEffects();
    expect(result.current.lastSyncError).toBeNull();
    expect(result.current.isSyncing).toBe(false);
    expect(errorSpy).not.toHaveBeenCalledWith("Sync failed:", expect.anything());
    errorSpy.mockRestore();
  });

  it("stops a previous user's run that finishes mid-pass, leaving the new run's follow-up alone", async () => {
    // A's pass is still checking for pending changes when B signs in.
    const aPendingCheck = deferred<boolean>();
    mockHasUnsyncedChanges.mockReturnValueOnce(aPendingCheck.promise);
    const { result, rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockHasUnsyncedChanges).toHaveBeenCalledTimes(1));

    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await flushEffects();
    const bSync = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(bSync.promise);
    mockUseAuth.mockReturnValue({ user: { id: "user-456" }, isApproved: true });
    rerender(undefined);
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));

    // B's screen joins B's run, asking for another pass.
    const joined = result.current.sync();
    // A's pass now finishes with changes pending. It must not act on B's
    // request (which would start a pass for A and clear B's flags).
    await act(async () => {
      aPendingCheck.resolve(true);
    });
    await flushEffects();
    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
    // Nor does A's pending check report into B's session.
    expect(result.current.hasPendingChanges).toBe(false);

    // B's run still honours its own follow-up.
    mockHasUnsyncedChanges.mockResolvedValueOnce(true);
    await act(async () => {
      bSync.resolve({ remoteChangeCount: 0 });
      await joined;
    });
    expect(mockSyncDatabase).toHaveBeenCalledTimes(3);
  });

  it("starts no pending check for a previous user's pass whose upload outlasts the session", async () => {
    // Desktop uploads after synchronize(), so the session can end mid-upload.
    const upload = deferred<UploadResult>();
    mockProcessPendingUploads.mockReturnValueOnce(upload.promise);
    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockProcessPendingUploads).toHaveBeenCalledTimes(1));

    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await flushEffects();
    await act(async () => {
      upload.resolve({ uploaded: 1, storageFull: 0 });
    });
    await flushEffects();

    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
  });

  it("still pushes a local edit when the pending check itself fails", async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    // Every check fails: the pending-count refresh, then the sync trigger's.
    mockHasUnsyncedChanges.mockRejectedValue(new Error("adapter unavailable"));
    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS);

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    expect(warnSpy).toHaveBeenCalledWith(
      "[DatabaseProvider] Could not check pending changes:",
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });

  it("pushes a local edit once edits pause for the debounce", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    mockHasUnsyncedChanges.mockResolvedValue(true);

    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS - 1);
    act(() => emitChanges(LOCAL_EDIT)); // a further edit restarts the wait
    await advance(AUTO_SYNC_DEBOUNCE_MS - 1);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);

    await advance(1);
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    expect(result.current.hasPendingChanges).toBe(true);
  });

  it("never schedules a sync for a sync's own writes, and stops after a clean sync", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    act(() => {
      emitChanges(null); // the subscription's initial emission
      emitChanges(SYNC_WRITE);
      emitChanges(UPLOAD_STATUS);
    });
    await advance(AUTO_SYNC_DEBOUNCE_MS * 2);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);

    // A local edit syncs once. That sync's own writes leave nothing pending,
    // so nothing follows it.
    mockHasUnsyncedChanges
      .mockResolvedValueOnce(true) // the pending-count refresh
      .mockResolvedValueOnce(true); // the sync trigger's check
    mockSyncDatabase.mockImplementationOnce(async () => {
      emitChanges(SYNC_WRITE);
      return { remoteChangeCount: 0 };
    });
    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS);
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));

    await advance(AUTO_SYNC_DEBOUNCE_MS * 10);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
  });

  it("does not loop on an upload that keeps failing after each sync", async () => {
    // Desktop uploads after synchronize(), so a failing upload leaves its
    // attachment dirty after every pass. Its status writes must not chain
    // another pass.
    mockHasUnsyncedChanges.mockResolvedValue(true);
    mockProcessPendingUploads.mockImplementation(async () => {
      emitChanges(UPLOAD_STATUS);
      return NO_UPLOADS;
    });
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    await flushEffects();

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("runs one more pass for an edit made while a sync was running", async () => {
    const first = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    act(() => emitChanges(LOCAL_EDIT));
    // The running pass missed the edit, so it is still pending afterwards.
    mockHasUnsyncedChanges.mockResolvedValueOnce(true);
    await act(async () => {
      first.resolve({ remoteChangeCount: 0 });
    });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    await settleInitialSync(result);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(2);
  });

  it("does not push local edits while offline, but still counts them", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    act(() => netInfoListener?.({ isConnected: false }));
    mockHasUnsyncedChanges.mockResolvedValue(true);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS);

    await waitFor(() => expect(result.current.hasPendingChanges).toBe(true));
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });

  it("does not push or count local edits for an unapproved user", async () => {
    jest.useFakeTimers();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: false });
    renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    mockHasUnsyncedChanges.mockResolvedValue(true);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS * 2);

    expect(mockSyncDatabase).not.toHaveBeenCalled();
    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
  });

  it("surfaces a failed sync, skips the requested extra pass, and clears it on success", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const failing = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(failing.promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    const joined = result.current.sync();
    await act(async () => {
      failing.reject(new Error("Push attachments (create) failed: row-level security"));
      await joined;
    });

    expect(result.current.lastSyncError).toBe(
      "Push attachments (create) failed: row-level security",
    );
    // A failing pass is not repeated back to back.
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.lastSyncError).toBeNull();
    errorSpy.mockRestore();
  });

  it("keys the identity guard on the user id, not the user object", async () => {
    const { result, rerender } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    // A token refresh hands out a new user object for the same user.
    mockUseAuth.mockReturnValue({ user: { id: TEST_USER.id }, isApproved: true });
    rerender(undefined);
    await flushEffects();

    expect(mockEnsureLocalIdentity).toHaveBeenCalledTimes(1);
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
  });
  it("shows a local edit as pending before its sync runs", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    expect(result.current.hasPendingChanges).toBe(false);

    mockHasUnsyncedChanges.mockResolvedValue(true);
    mockDirtyCounts.set("notes", 1);
    mockDirtyCounts.set("attachments", 1);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);

    expect(result.current.hasPendingChanges).toBe(true);
    expect(result.current.pendingChangesCount).toBe(2);
    // Only the login sync has run: the edit's own sync is still debounced.
    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
    expect(result.current.isSyncing).toBe(false);
  });

  it("clears the pending state once the edit's sync succeeds", async () => {
    jest.useFakeTimers();
    mockHasUnsyncedChanges.mockImplementation(async () => hasUnpushedRecords());
    mockSyncDatabase.mockImplementation(async () => {
      // The push marks every local change synced.
      mockDirtyCounts.clear();
      mockDeletedIds.clear();
      return { remoteChangeCount: 0 };
    });
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    mockDirtyCounts.set("notes", 1);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);
    expect(result.current.hasPendingChanges).toBe(true);
    expect(result.current.pendingChangesCount).toBe(1);

    await advance(AUTO_SYNC_DEBOUNCE_MS - PENDING_REFRESH_DEBOUNCE_MS);
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
    expect(result.current.hasPendingChanges).toBe(false);
    expect(result.current.pendingChangesCount).toBe(0);
  });

  it("counts a local deletion, which queries leave out, as pending", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    mockHasUnsyncedChanges.mockResolvedValue(true);
    mockDeletedIds.set("notes", ["note-1"]);
    act(() => emitChanges(LOCAL_DELETE));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);

    expect(result.current.hasPendingChanges).toBe(true);
    expect(result.current.pendingChangesCount).toBe(1);
  });

  it("runs one pending check for a burst of edits, not one per edit", async () => {
    // Autosave writes are already 500 ms apart; a shorter wait would count more often.
    expect(PENDING_REFRESH_DEBOUNCE_MS).toBeGreaterThanOrEqual(500);
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    mockHasUnsyncedChanges.mockClear();
    mockHasUnsyncedChanges.mockResolvedValue(true);

    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS - 1);
    act(() => emitChanges(LOCAL_EDIT)); // a further edit restarts the wait
    await advance(PENDING_REFRESH_DEBOUNCE_MS - 1);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS - 1);
    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();

    await advance(1);
    expect(mockHasUnsyncedChanges).toHaveBeenCalledTimes(1);
    expect(result.current.hasPendingChanges).toBe(true);
  });

  it("refreshes the pending count for an edit made while a sync runs", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);

    const running = deferred<{ remoteChangeCount: number }>();
    mockSyncDatabase.mockReturnValueOnce(running.promise);
    let syncing: Promise<unknown> = Promise.resolve();
    act(() => {
      syncing = result.current.sync();
    });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(2));

    mockHasUnsyncedChanges.mockResolvedValue(true);
    mockDirtyCounts.set("notes", 1);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);

    expect(result.current.isSyncing).toBe(true);
    expect(result.current.hasPendingChanges).toBe(true);
    expect(result.current.pendingChangesCount).toBe(1);

    await act(async () => {
      running.resolve({ remoteChangeCount: 0 });
      await syncing;
    });
  });

  it("does not refresh the pending count for a sync's own writes or upload-status updates", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    mockHasUnsyncedChanges.mockClear();

    act(() => {
      emitChanges(null); // the subscription's initial emission
      emitChanges(SYNC_WRITE);
      emitChanges(UPLOAD_STATUS);
    });
    await advance(AUTO_SYNC_DEBOUNCE_MS * 2);

    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
  });

  it("does not refresh the pending count before the identity guard clears", async () => {
    jest.useFakeTimers();
    // The guard is still resolving, so the local rows may be the previous user's.
    mockEnsureLocalIdentity.mockReturnValue(deferred<string>().promise);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    mockHasUnsyncedChanges.mockResolvedValue(true);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(AUTO_SYNC_DEBOUNCE_MS * 2);

    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
    expect(result.current.hasPendingChanges).toBe(false);
  });

  it("does not let a slow pending check overwrite a newer one", async () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    mockDirtyCounts.set("notes", 1);

    // A first edit shows as pending...
    mockHasUnsyncedChanges.mockResolvedValueOnce(true);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);
    expect(result.current.hasPendingChanges).toBe(true);
    expect(result.current.pendingChangesCount).toBe(1);

    // ...a second edit's refresh reads it as unpushed, but its read is slow...
    const slowCheck = deferred<boolean>();
    mockHasUnsyncedChanges.mockReturnValueOnce(slowCheck.promise);
    act(() => emitChanges(LOCAL_EDIT));
    await advance(PENDING_REFRESH_DEBOUNCE_MS);

    // ...and a sync that pushes both edits checks again and reports first.
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.hasPendingChanges).toBe(false);
    expect(result.current.pendingChangesCount).toBe(0);

    // The slow check's stale reading (pending, 1) is dropped.
    await act(async () => {
      slowCheck.resolve(true);
    });
    await flushEffects();

    expect(result.current.hasPendingChanges).toBe(false);
    expect(result.current.pendingChangesCount).toBe(0);
  });

  it("removes the change subscription and the pending refresh on unmount", async () => {
    jest.useFakeTimers();
    const { result, unmount } = renderHook(() => useDatabase(), { wrapper });
    await settleInitialSync(result);
    expect(mockChangeListeners).toHaveLength(1);
    mockHasUnsyncedChanges.mockClear();

    act(() => emitChanges(LOCAL_EDIT));
    unmount();
    expect(mockChangeListeners).toHaveLength(0);
    await advance(AUTO_SYNC_DEBOUNCE_MS * 2);

    expect(mockHasUnsyncedChanges).not.toHaveBeenCalled();
  });
});

describe("DatabaseProvider storage-full alert (issue #794)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetStorageFullAlert();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    mockFetchStorageUsage.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("alerts with the storage-full message when a sync's uploads hit the quota", async () => {
    const usage = { usedBytes: 52_000_000, quotaBytes: 52_428_800 };
    mockFetchStorageUsage.mockResolvedValue(usage);
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, storageFull: 1 });

    renderHook(() => useDatabase(), { wrapper });

    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        "Storage Full",
        storageFullMessage(usage.usedBytes, usage.quotaBytes),
      ),
    );
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  });

  it("alerts in the language chosen while the usage was read", async () => {
    const usage = { usedBytes: 52_000_000, quotaBytes: 52_428_800 };
    let resolveUsage!: (value: typeof usage) => void;
    mockFetchStorageUsage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUsage = resolve;
      }),
    );
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, storageFull: 1 });

    const { result } = renderHook(() => useLanguage(), {
      wrapper: ({ children }) => <LanguageProvider>{wrapper({ children })}</LanguageProvider>,
    });
    await waitFor(() => expect(mockFetchStorageUsage).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.setPreference("pl");
    });
    await act(async () => {
      resolveUsage(usage);
    });

    const pl = nativeTranslator("pl");
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(Alert.alert).toHaveBeenCalledWith(
      pl.t("native.mac.storageFullTitle"),
      storageFullMessage(usage.usedBytes, usage.quotaBytes, pl),
    );
  });

  it("still alerts when the usage can't be read", async () => {
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, storageFull: 2 });

    renderHook(() => useDatabase(), { wrapper });

    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        "Storage Full",
        storageFullMessage(undefined, undefined),
      ),
    );
  });

  it("alerts without the numbers when reading the usage stalls", async () => {
    jest.useFakeTimers();
    // A request that never settles.
    mockFetchStorageUsage.mockReturnValue(new Promise(() => {}));
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, storageFull: 1 });

    renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockFetchStorageUsage).toHaveBeenCalledTimes(1));
    expect(Alert.alert).not.toHaveBeenCalled();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(STORAGE_FULL_USAGE_TIMEOUT_MS);
    });

    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(Alert.alert).toHaveBeenCalledWith(
      "Storage Full",
      storageFullMessage(undefined, undefined),
    );
  });

  it("does not alert when no upload was refused", async () => {
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 1, storageFull: 0 });

    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockProcessPendingUploads).toHaveBeenCalled());
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
    expect(mockFetchStorageUsage).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("does not alert when the session ends while the usage is read", async () => {
    let resolveUsage!: (usage: { usedBytes: number; quotaBytes: number }) => void;
    mockFetchStorageUsage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUsage = resolve;
      }),
    );
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, storageFull: 1 });

    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockFetchStorageUsage).toHaveBeenCalledTimes(1));

    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await flushEffects();
    await act(async () => {
      resolveUsage({ usedBytes: 52_000_000, quotaBytes: 52_428_800 });
    });
    await flushEffects();

    expect(Alert.alert).not.toHaveBeenCalled();
  });
});

describe("DatabaseProvider notes refused for the content quota (ADR 0090)", () => {
  const SYNCED = { remoteChangeCount: 0, contentQuotaRefused: 0, contentUsage: null };
  const FULL = { usedBytes: DEFAULT_CONTENT_QUOTA_BYTES, quotaBytes: DEFAULT_CONTENT_QUOTA_BYTES };
  const REFUSED = { remoteChangeCount: 0, contentQuotaRefused: 1, contentUsage: FULL };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue(SYNCED);
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    mockFetchStorageUsage.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("alerts once that notes are full, and keeps it in the sync status until they fit", async () => {
    mockSyncDatabase.mockResolvedValue(REFUSED);
    const message = contentFullMessage(FULL.usedBytes, FULL.quotaBytes);

    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(result.current.isContentFull).toBe(true));
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
    expect(result.current.lastSyncError).toBe(message);
    expect(Alert.alert).toHaveBeenCalledWith("Notes Full", message);

    await act(async () => {
      await result.current.sync();
    });
    expect(Alert.alert).toHaveBeenCalledTimes(1);

    mockSyncDatabase.mockResolvedValue(SYNCED);
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.isContentFull).toBe(false);
    expect(result.current.lastSyncError).toBeNull();
  });

  it("alerts in the language chosen since launch, and a new language starts no sync", async () => {
    let choose: ReturnType<typeof useLanguage>["setPreference"] = () => "en";
    const { result } = renderHook(
      () => {
        choose = useLanguage().setPreference;
        return useDatabase();
      },
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <LanguageProvider>
            <DatabaseProvider>{children}</DatabaseProvider>
          </LanguageProvider>
        ),
      },
    );
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());
    await waitFor(() => expect(result.current.isSyncing).toBe(false));
    const syncs = mockSyncDatabase.mock.calls.length;

    act(() => void choose("pl"));
    await flushEffects();
    expect(mockSyncDatabase).toHaveBeenCalledTimes(syncs);

    mockSyncDatabase.mockResolvedValue(REFUSED);
    await act(async () => {
      await result.current.sync();
    });
    expect(Alert.alert).toHaveBeenCalledWith(
      "Brak miejsca na notatki",
      contentFullMessage(FULL.usedBytes, FULL.quotaBytes, nativeTranslator("pl")),
    );
  });

  it("an unrelated failure after a refusal reads as a sync failure, not notes full", async () => {
    mockSyncDatabase.mockResolvedValue(REFUSED);
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(result.current.isContentFull).toBe(true));
    await waitFor(() => expect(result.current.isSyncing).toBe(false));

    // A later pass fails for another reason (a 500, RLS…).
    mockSyncDatabase.mockRejectedValue(new Error("Push notes (create) failed: server error"));
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.isContentFull).toBe(false);
    expect(result.current.lastSyncError).toBe("Push notes (create) failed: server error");

    // The next refusal tells the user again.
    mockSyncDatabase.mockResolvedValue(REFUSED);
    await act(async () => {
      await result.current.sync();
    });
    expect(result.current.isContentFull).toBe(true);
    expect(Alert.alert).toHaveBeenCalledTimes(2);
  });

  it("stays quiet when nothing was refused", async () => {
    const { result } = renderHook(() => useDatabase(), { wrapper });

    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());
    await waitFor(() => expect(result.current.isSyncing).toBe(false));

    expect(result.current.isContentFull).toBe(false);
    expect(Alert.alert).not.toHaveBeenCalled();
  });
});

describe("DatabaseProvider attachment prefetch (ADR-0086)", () => {
  const mockPrefetch = jest.requireMock("@/lib/data").prefetchAttachmentImages as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    mockPrefetch.mockResolvedValue({ downloaded: 0 });
  });

  it("prefetches images after a successful sync, cancelled once the session ends", async () => {
    const { rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockPrefetch).toHaveBeenCalledTimes(1));
    const [{ isCancelled }] = mockPrefetch.mock.calls[0] as [{ isCancelled: () => boolean }];
    expect(isCancelled()).toBe(false);
    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender({});
    await flushEffects();
    expect(isCancelled()).toBe(true);
  });

  it("does not prefetch after a failed sync", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSyncDatabase.mockRejectedValue(new Error("boom"));
    renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalled());
    await flushEffects();
    expect(mockPrefetch).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("DatabaseProvider activity days (ADR-0088)", () => {
  // Already a jest.fn from the react-native jest preset, shared by every test in
  // this file, so save the preset's implementation and put it back afterwards.
  const mockAppStateAddEventListener = AppState.addEventListener as unknown as jest.Mock;
  let presetAppStateImpl: ReturnType<jest.Mock["getMockImplementation"]>;
  let appStateListener: ((state: AppStateStatus) => void) | undefined;

  /** The days markAppOpened has queued. */
  function queuedDays(): unknown {
    const state = mockLocalStorage.get("drafto_activity_days") as { days?: unknown } | undefined;
    return state?.days ?? [];
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
    mockLocalStorage.clear();
    appStateListener = undefined;
    presetAppStateImpl = mockAppStateAddEventListener.getMockImplementation();
    mockAppStateAddEventListener.mockImplementation(
      (_type: string, listener: (state: AppStateStatus) => void): NativeEventSubscription => {
        appStateListener = listener;
        return { remove: jest.fn() } as unknown as NativeEventSubscription;
      },
    );
  });

  afterEach(() => {
    mockAppStateAddEventListener.mockImplementation(
      presetAppStateImpl ?? (() => ({ remove: jest.fn() })),
    );
  });

  it("marks today when the app comes to the front while a sync started behind other windows runs", async () => {
    // syncDatabase is mocked, so the running pass marks nothing, like a pass
    // that started while the app was behind other windows. The foreground sync() joins it
    // and never calls syncDatabase itself.
    let finishSync: (value: { remoteChangeCount: number }) => void = () => undefined;
    mockSyncDatabase.mockImplementationOnce(() => new Promise((resolve) => (finishSync = resolve)));
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(mockSyncDatabase).toHaveBeenCalledTimes(1));

    await act(async () => {
      appStateListener?.("active");
      await Promise.resolve();
    });
    // Nothing is left to push, so the pass settles without going round again.
    await act(async () => {
      finishSync({ remoteChangeCount: 0 });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.isSyncing).toBe(false));

    expect(mockSyncDatabase).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(queuedDays()).toEqual([utcDay(new Date())]));
  });

  it("marks no day when the app leaves the front", async () => {
    const { result } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(result.current.lastSyncedAt).not.toBeNull());

    await act(async () => {
      appStateListener?.("background");
      appStateListener?.("inactive");
      await Promise.resolve();
    });

    expect(mockLocalStorage.size).toBe(0);
  });

  it("marks no day while the local data may still be another user's", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockEnsureLocalIdentity.mockResolvedValue("unsafe");
    renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    await act(async () => {
      appStateListener?.("active");
      await Promise.resolve();
    });

    expect(mockSyncDatabase).not.toHaveBeenCalled();
    expect(mockLocalStorage.size).toBe(0);
    errorSpy.mockRestore();
  });

  it("marks no day for an unapproved user, who never syncs", async () => {
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: false });
    renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    await act(async () => {
      appStateListener?.("active");
      await Promise.resolve();
    });

    expect(mockLocalStorage.size).toBe(0);
  });
});

describe("DatabaseProvider content_text backfill (ADR-0110)", () => {
  const mockBackfill = backfillNoteContentText as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: true });
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(NO_UPLOADS);
    mockCleanupOrphanedFiles.mockResolvedValue(undefined);
    mockEnsureLocalIdentity.mockResolvedValue("ready");
  });

  it("backfills the app database once on mount, and not again on a re-render", async () => {
    const { result, rerender } = renderHook(() => useDatabase(), { wrapper });
    await waitFor(() => expect(result.current.lastSyncedAt).not.toBeNull());

    expect(mockBackfill).toHaveBeenCalledTimes(1);
    expect(mockBackfill).toHaveBeenCalledWith(database);
    expect(mockBackfill.mock.calls[0][0]).toBe(database);

    // A plain re-render, a token refresh (new user object), losing approval and
    // a sign-out all re-render the provider without remounting it.
    rerender(undefined);
    mockUseAuth.mockReturnValue({ user: { id: TEST_USER.id }, isApproved: true });
    rerender(undefined);
    mockUseAuth.mockReturnValue({ user: TEST_USER, isApproved: false });
    rerender(undefined);
    mockUseAuth.mockReturnValue({ user: null, isApproved: false });
    rerender(undefined);
    await flushEffects();

    expect(mockBackfill).toHaveBeenCalledTimes(1);
  });

  it("backfills even when no user is signed in, since the column is local-only", async () => {
    mockUseAuth.mockReturnValue({ user: null, isApproved: false });

    renderHook(() => useDatabase(), { wrapper });
    await flushEffects();

    expect(mockBackfill).toHaveBeenCalledTimes(1);
    expect(mockBackfill).toHaveBeenCalledWith(database);
    expect(mockSyncDatabase).not.toHaveBeenCalled();
  });
});
