import React from "react";
import { Linking } from "react-native";
import { renderHook, act, waitFor } from "@testing-library/react-native";
import type { User } from "@supabase/supabase-js";
import { requestAccountDeletion, type AccountDeletionResult } from "@drafto/shared";

import { database } from "@/db";
import { syncDatabase, resetSyncState } from "@/db/sync";
import { AuthProvider, useAuth } from "@/providers/auth-provider";
import { supabase } from "@/lib/supabase";
import * as approvalCache from "@/lib/approval-cache";
import { deleteAllLocalAttachments, processPendingUploads } from "@/lib/data";
import {
  clearAccountDeletedNotice,
  isAccountDeletedNoticeShown,
  reportAccountDeleted,
} from "@/lib/account-deleted-notice";

jest.mock("@/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: jest.fn(),
      onAuthStateChange: jest.fn(() => ({
        data: { subscription: { unsubscribe: jest.fn() } },
      })),
      signOut: jest.fn(),
      setSession: jest.fn(),
      exchangeCodeForSession: jest.fn(),
    },
    from: jest.fn(),
  },
}));

jest.mock("@/lib/approval-cache");

jest.mock("@drafto/shared", () => ({
  ...jest.requireActual("@drafto/shared"),
  requestAccountDeletion: jest.fn(),
}));

jest.mock("@/lib/config", () => ({
  apiUrl: "https://api.drafto.test",
}));

jest.mock("@/db", () => ({
  database: {
    write: jest.fn((work: () => Promise<void>) => work()),
    unsafeResetDatabase: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("@/db/sync", () => ({
  syncDatabase: jest.fn(),
  resetSyncState: jest.fn(),
}));

jest.mock("@/lib/data", () => ({
  processPendingUploads: jest.fn(),
  deleteAllLocalAttachments: jest.fn(),
}));

const mockSupabase = supabase as jest.Mocked<typeof supabase>;
const mockApprovalCache = approvalCache as jest.Mocked<typeof approvalCache>;
const mockDatabase = database as unknown as {
  write: jest.Mock;
  unsafeResetDatabase: jest.Mock;
};
const mockSyncDatabase = syncDatabase as jest.Mock;
const mockResetSyncState = resetSyncState as jest.Mock;
const mockProcessPendingUploads = processPendingUploads as jest.Mock;
const mockDeleteAllLocalAttachments = deleteAllLocalAttachments as jest.Mock;
const mockRequestAccountDeletion = requestAccountDeletion as jest.Mock;

function wrapper({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

const TEST_USER = { id: "user-123" } as unknown as User;

function mockProfileQuery(data: { is_approved: boolean } | null, error: unknown) {
  (mockSupabase.from as jest.Mock).mockReturnValue({
    select: jest.fn().mockReturnValue({
      eq: jest.fn().mockReturnValue({
        single: jest.fn().mockResolvedValue({ data, error }),
      }),
    }),
  });
}

describe("AuthProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    mockApprovalCache.clearCachedApproval.mockResolvedValue(undefined);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(0);
    mockDeleteAllLocalAttachments.mockResolvedValue(undefined);
  });

  it("loads with no session and sets isLoading false", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: null },
    });

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.user).toBeNull();
    expect(result.current.isApproved).toBe(false);
  });

  it("checks approval online and caches result scoped by userId", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isApproved).toBe(true);
    expect(mockApprovalCache.setCachedApproval).toHaveBeenCalledWith("user-123", true);
  });

  it("falls back to cached approval when network fails", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery(null, { message: "Network error", code: "NETWORK_ERROR" });
    mockApprovalCache.getCachedApproval.mockResolvedValue(true);

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isApproved).toBe(true);
    expect(mockApprovalCache.getCachedApproval).toHaveBeenCalledWith("user-123");
  });

  it("clears cached approval and resets the local database on sign out", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockApprovalCache.clearCachedApproval).toHaveBeenCalledWith("user-123");
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(result.current.isApproved).toBe(false);
  });

  it("attempts a final sync before destroying the Supabase session", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockProcessPendingUploads).toHaveBeenCalled();
    expect(mockSyncDatabase).toHaveBeenCalled();
    expect(mockSyncDatabase.mock.invocationCallOrder[0]).toBeLessThan(
      (mockSupabase.auth.signOut as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it("skips the final sync for a caller that has just synced and counted itself", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.signOut({ skipFinalSync: true });
    });

    expect(mockProcessPendingUploads).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();
    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(result.current.user).toBeNull();
  });

  it("completes sign out even if the final sync fails", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    mockSyncDatabase.mockRejectedValue(new Error("network offline"));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.signOut()).resolves.toBeUndefined();
    });

    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(result.current.isApproved).toBe(false);
    warnSpy.mockRestore();
  });

  it("completes sign out even if the local database reset fails", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    mockDatabase.unsafeResetDatabase.mockRejectedValueOnce(new Error("reset failed"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.signOut()).resolves.toBeUndefined();
    });

    expect(result.current.isApproved).toBe(false);
    errorSpy.mockRestore();
  });

  it("completes sign out even if deleting local attachments fails", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    mockDeleteAllLocalAttachments.mockRejectedValue(new Error("fs error"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.signOut()).resolves.toBeUndefined();
    });

    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    expect(result.current.isApproved).toBe(false);
    errorSpy.mockRestore();
  });

  it("invalidates the in-flight sync on sign out", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.signOut();
    });

    // Invalidated after the session is destroyed and before the DB reset, so a
    // subsequently signed-in user can't coalesce onto this session's stale sync.
    expect(mockResetSyncState).toHaveBeenCalled();
    expect(mockResetSyncState.mock.invocationCallOrder[0]).toBeGreaterThan(
      (mockSupabase.auth.signOut as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(mockResetSyncState.mock.invocationCallOrder[0]).toBeLessThan(
      mockDatabase.unsafeResetDatabase.mock.invocationCallOrder[0],
    );
  });

  it("completes sign out even when the final sync never settles (timeout path)", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    mockProcessPendingUploads.mockResolvedValue(0);
    // A flush that never settles must not wedge sign-out — withTimeout fires.
    mockSyncDatabase.mockReturnValue(new Promise<never>(() => {}));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    jest.useFakeTimers();
    try {
      await act(async () => {
        const pending = result.current.signOut();
        // Advance past FINAL_SYNC_TIMEOUT_MS (10s) so withTimeout rejects and
        // sign-out proceeds to reset regardless of the hung flush.
        await jest.advanceTimersByTimeAsync(10_000);
        await pending;
      });
    } finally {
      jest.useRealTimers();
    }

    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps the default (global) scope on a plain sign-out", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith();
    expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
  });

  it("still resets local data when clearing the approval cache fails", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    mockApprovalCache.clearCachedApproval.mockRejectedValue(new Error("keychain locked"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.signOut()).resolves.toBeUndefined();
    });

    // The cache clear is best-effort: its failure must not skip the sync
    // invalidation, database reset, and attachment wipe that follow it — those
    // are the actual cross-account guarantees.
    expect(mockResetSyncState).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("AuthProvider — deleteAccount", () => {
  const SIGNED_IN_SESSION = { access_token: "access-token-123", user: TEST_USER };

  beforeEach(() => {
    jest.clearAllMocks();
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    mockApprovalCache.clearCachedApproval.mockResolvedValue(undefined);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(0);
    mockDeleteAllLocalAttachments.mockResolvedValue(undefined);
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: SIGNED_IN_SESSION },
    });
    mockProfileQuery({ is_approved: true }, null);
  });

  async function renderSignedIn() {
    const rendered = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => {
      expect(rendered.result.current.isLoading).toBe(false);
    });
    expect(rendered.result.current.user?.id).toBe("user-123");
    return rendered;
  }

  function expectNothingReset() {
    expect(mockSupabase.auth.signOut).not.toHaveBeenCalled();
    expect(mockApprovalCache.clearCachedApproval).not.toHaveBeenCalled();
    expect(mockResetSyncState).not.toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).not.toHaveBeenCalled();
  }

  it("on success, sends the fresh token to the API, then signs out locally and wipes local data", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    const { result } = await renderSignedIn();

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "ok" });
    expect(mockRequestAccountDeletion).toHaveBeenCalledWith({
      baseUrl: "https://api.drafto.test",
      accessToken: "access-token-123",
    });
    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mockRequestAccountDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      (mockSupabase.auth.signOut as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(mockApprovalCache.clearCachedApproval).toHaveBeenCalledWith("user-123");
    expect(mockResetSyncState).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(result.current.session).toBeNull();
    expect(result.current.user).toBeNull();
    expect(result.current.isApproved).toBe(false);
  });

  describe("the login screen's deletion confirmation", () => {
    afterEach(() => clearAccountDeletedNotice());

    it("is raised once the server confirms the deletion", async () => {
      mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
      const { result } = await renderSignedIn();

      await act(async () => {
        await result.current.deleteAccount();
      });

      expect(isAccountDeletedNoticeShown()).toBe(true);
    });

    it("is not raised when the deletion did not happen", async () => {
      mockRequestAccountDeletion.mockResolvedValue({ status: "network" });
      const { result } = await renderSignedIn();

      await act(async () => {
        await result.current.deleteAccount();
      });

      expect(isAccountDeletedNoticeShown()).toBe(false);
    });
  });

  it("skips the pre-sign-out flush, since the account's server data is already gone", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockProcessPendingUploads).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();
  });

  it("still finishes the local wipe when a best-effort reset step fails", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    mockDatabase.unsafeResetDatabase.mockRejectedValueOnce(new Error("reset failed"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { result } = await renderSignedIn();

    await act(async () => {
      await expect(result.current.deleteAccount()).resolves.toEqual({ status: "ok" });
    });

    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(result.current.session).toBeNull();
    errorSpy.mockRestore();
  });

  it("still wipes local data if the local sign-out throws after deletion", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    const { result } = await renderSignedIn();
    (mockSupabase.auth.signOut as jest.Mock).mockRejectedValue(new Error("storage locked"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "ok" });
    expect(mockApprovalCache.clearCachedApproval).toHaveBeenCalledWith("user-123");
    expect(mockResetSyncState).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(result.current.session).toBeNull();
    errorSpy.mockRestore();
  });

  const failures: AccountDeletionResult[] = [
    { status: "network" },
    { status: "unauthorized" },
    { status: "last-admin" },
    { status: "failed", httpStatus: 500 },
  ];

  it.each(failures)(
    "returns $status and keeps the session and local data intact",
    async (failure) => {
      mockRequestAccountDeletion.mockResolvedValue(failure);
      const { result } = await renderSignedIn();

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual(failure);
      expectNothingReset();
      expect(result.current.session).not.toBeNull();
      expect(result.current.user?.id).toBe("user-123");
      expect(result.current.isApproved).toBe(true);
    },
  );

  it("returns unauthorized without calling the API when there is no access token", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    const { result } = await renderSignedIn();

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "unauthorized" });
    expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
    expectNothingReset();
    expect(result.current.user?.id).toBe("user-123");
  });

  it("forwards the Apple grant with the request", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    const grant = { authorizationCode: "apple-code", clientId: "eu.drafto.web.auth" };
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount(grant, "user-123");
    });

    expect(mockRequestAccountDeletion).toHaveBeenCalledWith({
      baseUrl: "https://api.drafto.test",
      accessToken: "access-token-123",
      appleRevocation: grant,
    });
  });

  it("deletes nothing when the session switched to another user during the Apple step", async () => {
    const { result } = await renderSignedIn();
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { access_token: "other-token", user: { ...TEST_USER, id: "user-999" } } },
    });

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount(
        { authorizationCode: "apple-code", clientId: "eu.drafto.web.auth" },
        "user-123",
      );
    });

    expect(outcome).toEqual({ status: "unauthorized" });
    expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
    expectNothingReset();
  });
});

const RECOVERY_LINK = "eu.drafto.desktop://auth/recovery?code=recovery-code";
const OAUTH_LINK = "eu.drafto.desktop://auth/callback?code=oauth-code";
const EXPIRED_LINK =
  "eu.drafto.desktop://auth/recovery#error_description=Email+link+is+invalid+or+has+expired";

describe("AuthProvider — password recovery", () => {
  let linkHandler: ((event: { url: string }) => void) | null = null;
  let initialUrl: string | null = null;

  /** Replays an auth event through the listener the provider registered. */
  function emitAuthEvent(event: string) {
    const handler = (mockSupabase.auth.onAuthStateChange as jest.Mock).mock.calls[0][0] as (
      event: string,
      session: unknown,
    ) => void;
    handler(event, null);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    mockApprovalCache.clearCachedApproval.mockResolvedValue(undefined);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue(0);
    mockDeleteAllLocalAttachments.mockResolvedValue(undefined);
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session: null } });
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({});
    (mockSupabase.auth.setSession as jest.Mock).mockResolvedValue({ data: {}, error: null });
    (mockSupabase.auth.exchangeCodeForSession as jest.Mock).mockResolvedValue({
      data: {},
      error: null,
    });
    mockProfileQuery({ is_approved: true }, null);

    linkHandler = null;
    initialUrl = null;
    jest.spyOn(Linking, "addEventListener").mockImplementation((_type, handler) => {
      linkHandler = handler as (event: { url: string }) => void;
      return { remove: jest.fn() } as unknown as ReturnType<typeof Linking.addEventListener>;
    });
    jest.spyOn(Linking, "getInitialURL").mockImplementation(() => Promise.resolve(initialUrl));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("is not recovering by default", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isRecovering).toBe(false);
    expect(result.current.recoveryError).toBeNull();
  });

  it("enters recovery on a PASSWORD_RECOVERY auth event", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    act(() => {
      emitAuthEvent("PASSWORD_RECOVERY");
    });

    expect(result.current.isRecovering).toBe(true);
  });

  it("leaves an ordinary sign-in out of recovery mode", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    act(() => {
      emitAuthEvent("SIGNED_IN");
    });

    expect(result.current.isRecovering).toBe(false);
  });

  it("enters recovery and establishes the session from a deep link", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: RECOVERY_LINK });
    });

    expect(result.current.isRecovering).toBe(true);
    expect(result.current.recoveryError).toBeNull();
    expect(mockSupabase.auth.exchangeCodeForSession as jest.Mock).toHaveBeenCalled();
  });

  it("handles a recovery link the app was cold-started with", async () => {
    initialUrl = RECOVERY_LINK;

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isRecovering).toBe(true);
    });
  });

  it("ignores a deep link that is not a recovery callback", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: OAUTH_LINK });
    });

    expect(result.current.isRecovering).toBe(false);
    expect(mockSupabase.auth.exchangeCodeForSession as jest.Mock).not.toHaveBeenCalled();
  });

  it("surfaces an expired recovery link as a recovery error", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: EXPIRED_LINK });
    });

    // Still "recovering" — the reset screen is what shows the message, so the
    // guard must keep the user there rather than bouncing them to login.
    expect(result.current.isRecovering).toBe(true);
    expect(result.current.recoveryError).toEqual({
      key: "native.mac.resetLinkFailed",
      detail: "Email link is invalid or has expired",
    });
  });

  it("leaves recovery mode when endRecovery is called", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: EXPIRED_LINK });
    });

    act(() => {
      result.current.endRecovery();
    });

    expect(result.current.isRecovering).toBe(false);
    expect(result.current.recoveryError).toBeNull();
  });

  it("leaves recovery mode on sign-out, so no orphaned recovery state survives", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: RECOVERY_LINK });
    });

    await act(async () => {
      await result.current.signOut();
    });

    expect(result.current.isRecovering).toBe(false);
    expect(result.current.recoveryError).toBeNull();
  });
});

describe("AuthProvider — approval re-checks", () => {
  const SIGNED_IN_SESSION = { access_token: "access-token-123", user: TEST_USER };

  /** Replays an auth event, with a session, through the listener the provider registered. */
  function emitAuthEvent(event: string, session: unknown) {
    const handler = (mockSupabase.auth.onAuthStateChange as jest.Mock).mock.calls[0][0] as (
      event: string,
      session: unknown,
    ) => void;
    handler(event, session);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: SIGNED_IN_SESSION },
    });
    mockProfileQuery({ is_approved: true }, null);
  });

  afterEach(() => clearAccountDeletedNotice());

  async function renderSignedIn() {
    const rendered = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => {
      expect(rendered.result.current.isLoading).toBe(false);
    });
    expect(mockSupabase.from).toHaveBeenCalledTimes(1);
    return rendered;
  }

  it("re-checks an approved user quietly on their token refresh, keeping the screen", async () => {
    // A full re-check put the approval gate back in flight, and the route guard used to swap
    // the whole app for a spinner while it was: every hourly refresh threw the user out of
    // the open note. The quiet re-check never sets isCheckingApproval.
    const { result } = await renderSignedIn();
    const refreshed = { ...SIGNED_IN_SESSION, access_token: "refreshed-token" };

    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", refreshed);
      expect(result.current.isCheckingApproval).toBe(false);
    });

    expect(result.current.isCheckingApproval).toBe(false);
    expect(result.current.session).toBe(refreshed);
    expect(result.current.isApproved).toBe(true);
    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("sends a user suspended mid-session to the inactive screen on their token refresh", async () => {
    // ADR 0094: an admin's Suspend must reach a session that is already open.
    const { result } = await renderSignedIn();

    mockProfileQuery({ is_approved: false }, null);
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { ...SIGNED_IN_SESSION, access_token: "refreshed-token" });
    });

    expect(result.current.isApproved).toBe(false);
    expect(result.current.isCheckingApproval).toBe(false);
    expect(mockApprovalCache.setCachedApproval).toHaveBeenCalledWith("user-123", false);
  });

  it("keeps an approved user in when the quiet re-check fails", async () => {
    const { result } = await renderSignedIn();

    mockProfileQuery(null, { message: "network down" });
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { ...SIGNED_IN_SESSION, access_token: "refreshed-token" });
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
    expect(result.current.isApproved).toBe(true);
    expect(mockApprovalCache.setCachedApproval).not.toHaveBeenCalledWith("user-123", false);
  });

  it("still re-checks an unapproved user on their token refresh, picking up an approval", async () => {
    mockProfileQuery({ is_approved: false }, null);
    const { result } = await renderSignedIn();
    expect(result.current.isApproved).toBe(false);

    mockProfileQuery({ is_approved: true }, null);
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { ...SIGNED_IN_SESSION, access_token: "refreshed-token" });
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
    expect(result.current.isApproved).toBe(true);
  });

  it("still checks a token refresh that carries a different user", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { user: { id: "someone-else" } });
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("checks approval again on a new sign-in", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("SIGNED_IN", SIGNED_IN_SESSION);
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("checks again after a sign-out and a fresh session for the same user", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("SIGNED_OUT", null);
    });
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", SIGNED_IN_SESSION);
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  /** A profiles query that answers with `result`, whenever that settles. */
  function profileQueryResolving(result: Promise<{ data: unknown; error: unknown }>) {
    return { select: () => ({ eq: () => ({ single: () => result }) }) };
  }

  it("ignores a slower check for an account that was replaced meanwhile", async () => {
    // The login screen stays up during a check, so a second sign-in can overtake the first
    // one's check. The first result must not decide the second account's screen.
    const { result } = await renderSignedIn();
    let resolveFirst: (value: { data: unknown; error: unknown }) => void = () => {};
    const slowFirst = new Promise<{ data: unknown; error: unknown }>((resolve) => {
      resolveFirst = resolve;
    });
    (mockSupabase.from as jest.Mock)
      .mockReturnValueOnce(profileQueryResolving(slowFirst))
      .mockReturnValueOnce(
        profileQueryResolving(Promise.resolve({ data: { is_approved: false }, error: null })),
      );

    await act(async () => {
      emitAuthEvent("SIGNED_IN", SIGNED_IN_SESSION);
    });
    await act(async () => {
      emitAuthEvent("SIGNED_IN", { user: { id: "user-b" }, access_token: "token-b" });
    });
    expect(result.current.isApproved).toBe(false);
    expect(result.current.isCheckingApproval).toBe(false);

    await act(async () => {
      resolveFirst({ data: { is_approved: true }, error: null });
    });

    expect(result.current.user?.id).toBe("user-b");
    expect(result.current.isApproved).toBe(false);
    expect(result.current.isCheckingApproval).toBe(false);
  });

  it("drops a check still in flight when the session ends", async () => {
    const { result } = await renderSignedIn();
    let resolveCheck: (value: { data: unknown; error: unknown }) => void = () => {};
    (mockSupabase.from as jest.Mock).mockReturnValueOnce(
      profileQueryResolving(
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
      ),
    );

    await act(async () => {
      emitAuthEvent("SIGNED_IN", SIGNED_IN_SESSION);
    });
    expect(result.current.isCheckingApproval).toBe(true);

    await act(async () => {
      emitAuthEvent("SIGNED_OUT", null);
    });
    expect(result.current.isCheckingApproval).toBe(false);

    await act(async () => {
      resolveCheck({ data: { is_approved: true }, error: null });
    });
    expect(result.current.isApproved).toBe(false);
  });

  it("drops a stale account-deleted confirmation on a new sign-in", async () => {
    await renderSignedIn();
    reportAccountDeleted();

    await act(async () => {
      emitAuthEvent("SIGNED_IN", SIGNED_IN_SESSION);
    });

    expect(isAccountDeletedNoticeShown()).toBe(false);
  });
});
