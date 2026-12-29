import React from "react";
import { Linking, Platform } from "react-native";
import * as AppleAuthentication from "expo-apple-authentication";
import * as WebBrowser from "expo-web-browser";
import { renderHook, act, waitFor } from "@testing-library/react-native";
import { GoogleSignin } from "@react-native-google-signin/google-signin";
import type { User } from "@supabase/supabase-js";
import {
  buildAppleRevocationDeepLink,
  requestAccountDeletion,
  type AccountDeletionResult,
} from "@drafto/shared";

import { database } from "@/db";
import { syncDatabase, resetSyncState } from "@/db/sync";
import { AuthProvider, useAuth } from "@/providers/auth-provider";
import { supabase } from "@/lib/supabase";
import * as approvalCache from "@/lib/approval-cache";
import { deleteAllLocalAttachments, processPendingUploads } from "@/lib/data/attachment-queue";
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

jest.mock("@/lib/data/attachment-queue", () => ({
  processPendingUploads: jest.fn(),
  deleteAllLocalAttachments: jest.fn(),
}));

jest.mock("expo-crypto", () => ({
  getRandomValues: <T extends Uint8Array>(array: T): T => array.fill(7) as T,
}));

const mockOpenAuthSession = jest.mocked(WebBrowser.openAuthSessionAsync);

jest.mock("@drafto/shared", () => ({
  ...jest.requireActual("@drafto/shared"),
  requestAccountDeletion: jest.fn(),
}));

// Read lazily through a getter: the factory runs during the hoisted imports,
// before `mockExpoExtra` is initialised.
const mockExpoExtra: { apiUrl?: string } = {};
jest.mock("expo-constants", () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return { extra: mockExpoExtra };
    },
  },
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
const mockAppleSignIn = jest.mocked(AppleAuthentication.signInAsync);
const mockGoogleSignOut = jest.mocked(GoogleSignin.signOut);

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
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, failed: 0 });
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

  it("sets isApproved false when network fails and no cache exists", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery(null, { message: "Network error", code: "NETWORK_ERROR" });
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isApproved).toBe(false);
  });

  it("defaults to not approved when cache read throws", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery(null, { message: "Network error", code: "NETWORK_ERROR" });
    mockApprovalCache.getCachedApproval.mockRejectedValue(new Error("storage down"));

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isApproved).toBe(false);
  });

  it("keeps approval true when cache write throws", async () => {
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { user: TEST_USER } },
    });
    mockProfileQuery({ is_approved: true }, null);
    mockApprovalCache.setCachedApproval.mockRejectedValue(new Error("storage down"));

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.isApproved).toBe(true);
  });

  it("clears cached approval on sign out", async () => {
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
    expect(result.current.isApproved).toBe(false);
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

    // The final flush uploads attachments and syncs metadata while the session
    // is still valid — i.e. before supabase.auth.signOut() is called.
    expect(mockProcessPendingUploads).toHaveBeenCalled();
    // An ordinary sign-out keeps the default (global) scope.
    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith();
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
    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(result.current.user).toBeNull();
  });

  it("deletes locally cached attachment files on sign out", async () => {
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

    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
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

    // Sign-out still tore down the session and reset the local DB despite the
    // failed final sync.
    expect(mockSupabase.auth.signOut).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(result.current.isApproved).toBe(false);
    warnSpy.mockRestore();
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

const TEST_SESSION = { user: TEST_USER, access_token: "access-token-abc" };

describe("AuthProvider — account deletion", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExpoExtra.apiUrl = "https://api.drafto.test";
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    mockApprovalCache.clearCachedApproval.mockResolvedValue(undefined);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, failed: 0 });
    mockDeleteAllLocalAttachments.mockResolvedValue(undefined);
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: TEST_SESSION },
    });
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({ error: null });
    mockProfileQuery({ is_approved: true }, null);
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
  });

  async function renderSignedIn() {
    const rendered = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => {
      expect(rendered.result.current.isLoading).toBe(false);
    });
    expect(rendered.result.current.user?.id).toBe("user-123");
    return rendered;
  }

  it("deletes the account with the session's access token and the configured API URL", async () => {
    const { result } = await renderSignedIn();

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "ok" });
    expect(mockRequestAccountDeletion).toHaveBeenCalledTimes(1);
    expect(mockRequestAccountDeletion).toHaveBeenCalledWith({
      baseUrl: "https://api.drafto.test",
      accessToken: "access-token-abc",
    });
  });

  it("uses the freshest access token from the Supabase client", async () => {
    const { result } = await renderSignedIn();
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: { ...TEST_SESSION, access_token: "rotated-token" } },
    });

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockRequestAccountDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: "rotated-token" }),
    );
  });

  it("falls back to the production origin when no API URL is configured", async () => {
    delete mockExpoExtra.apiUrl;
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockRequestAccountDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://drafto.eu" }),
    );
  });

  it("wipes local data and signs out locally, without a final sync, on success", async () => {
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    // The account is already gone server-side, so there is nothing to flush.
    expect(mockProcessPendingUploads).not.toHaveBeenCalled();
    expect(mockSyncDatabase).not.toHaveBeenCalled();

    expect(mockSupabase.auth.signOut).toHaveBeenCalledTimes(1);
    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mockApprovalCache.clearCachedApproval).toHaveBeenCalledWith("user-123");
    expect(mockResetSyncState).toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();

    // Deletion is confirmed before anything local is touched.
    expect(mockRequestAccountDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      (mockSupabase.auth.signOut as jest.Mock).mock.invocationCallOrder[0],
    );

    expect(result.current.session).toBeNull();
    expect(result.current.user).toBeNull();
    expect(result.current.isApproved).toBe(false);
  });

  it("still wipes local data if the local sign-out throws after deletion", async () => {
    const { result } = await renderSignedIn();
    (mockSupabase.auth.signOut as jest.Mock).mockRejectedValue(new Error("storage locked"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "ok" });
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).toHaveBeenCalled();
    expect(result.current.session).toBeNull();
    errorSpy.mockRestore();
  });

  it.each<Exclude<AccountDeletionResult, { status: "ok" }>>([
    { status: "network" },
    { status: "unauthorized" },
    { status: "last-admin" },
    { status: "failed", httpStatus: 500 },
  ])("keeps the session and local data intact on a $status result", async (failure) => {
    mockRequestAccountDeletion.mockResolvedValue(failure);
    const { result } = await renderSignedIn();

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual(failure);
    expect(mockSupabase.auth.signOut).not.toHaveBeenCalled();
    expect(mockApprovalCache.clearCachedApproval).not.toHaveBeenCalled();
    expect(mockResetSyncState).not.toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    expect(mockDeleteAllLocalAttachments).not.toHaveBeenCalled();
    expect(result.current.user?.id).toBe("user-123");
    expect(result.current.isApproved).toBe(true);
  });

  describe("the login screen's deletion confirmation", () => {
    afterEach(() => clearAccountDeletedNotice());

    it("is raised once the server confirms the deletion", async () => {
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

  it("reports unauthorized without calling the server when there is no access token", async () => {
    const { result } = await renderSignedIn();
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({ data: { session: null } });

    let outcome: AccountDeletionResult | undefined;
    await act(async () => {
      outcome = await result.current.deleteAccount();
    });

    expect(outcome).toEqual({ status: "unauthorized" });
    expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
    expect(mockAppleSignIn).not.toHaveBeenCalled();
    expect(mockSupabase.auth.signOut).not.toHaveBeenCalled();
    expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    expect(result.current.user?.id).toBe("user-123");
  });

  describe("Sign in with Apple revocation", () => {
    const APPLE_USER = {
      id: "user-123",
      app_metadata: { provider: "apple", providers: ["apple"] },
      identities: [{ id: "apple-sub", user_id: "user-123", identity_id: "i1", provider: "apple" }],
    } as unknown as User;
    const APPLE_SESSION = { user: APPLE_USER, access_token: "access-token-abc" };
    let platformOs: jest.ReplaceProperty<typeof Platform.OS>;

    beforeEach(() => {
      platformOs = jest.replaceProperty(Platform, "OS", "ios");
      (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
        data: { session: APPLE_SESSION },
      });
      mockAppleSignIn.mockResolvedValue({
        user: "apple-sub",
        state: null,
        fullName: null,
        email: null,
        realUserStatus: 1,
        identityToken: "identity-token",
        authorizationCode: "fresh-apple-code",
      });
    });

    afterEach(() => {
      platformOs.restore();
    });

    it("asks an Apple-linked iOS user to confirm with Apple and sends the fresh code", async () => {
      const { result } = await renderSignedIn();

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "ok" });
      expect(mockAppleSignIn).toHaveBeenCalledTimes(1);
      expect(mockRequestAccountDeletion).toHaveBeenCalledWith({
        baseUrl: "https://api.drafto.test",
        accessToken: "access-token-abc",
        appleRevocation: { authorizationCode: "fresh-apple-code", clientId: "eu.drafto.mobile" },
      });
      expect(mockAppleSignIn.mock.invocationCallOrder[0]).toBeLessThan(
        mockRequestAccountDeletion.mock.invocationCallOrder[0],
      );
      expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    });

    it("reads the session again after Apple's sheet, so a refreshed token is sent", async () => {
      const { result } = await renderSignedIn();
      (mockSupabase.auth.getSession as jest.Mock)
        .mockResolvedValueOnce({ data: { session: APPLE_SESSION } })
        .mockResolvedValueOnce({
          data: { session: { ...APPLE_SESSION, access_token: "refreshed-after-apple" } },
        });

      await act(async () => {
        await result.current.deleteAccount();
      });

      expect(mockRequestAccountDeletion).toHaveBeenCalledWith(
        expect.objectContaining({ accessToken: "refreshed-after-apple" }),
      );
      expect(
        (mockSupabase.auth.getSession as jest.Mock).mock.invocationCallOrder.at(-1),
      ).toBeGreaterThan(mockAppleSignIn.mock.invocationCallOrder[0]);
    });

    it("reports unauthorized, deleting nothing, if the session ended while Apple's sheet was open", async () => {
      const { result } = await renderSignedIn();
      (mockSupabase.auth.getSession as jest.Mock)
        .mockResolvedValueOnce({ data: { session: APPLE_SESSION } })
        .mockResolvedValueOnce({ data: { session: null } });

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "unauthorized" });
      expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
      expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    });

    it("deletes nothing if the session switched to another account while Apple's sheet was open", async () => {
      const { result } = await renderSignedIn();
      const otherUser = { ...APPLE_USER, id: "someone-else" } as unknown as User;
      (mockSupabase.auth.getSession as jest.Mock)
        .mockResolvedValueOnce({ data: { session: APPLE_SESSION } })
        .mockResolvedValueOnce({
          data: { session: { user: otherUser, access_token: "other-account-token" } },
        });

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "unauthorized" });
      expect(mockRequestAccountDeletion).not.toHaveBeenCalled();
      expect(mockSupabase.auth.signOut).not.toHaveBeenCalled();
      expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    });

    it("still deletes the account when the user cancels Apple's sheet", async () => {
      mockAppleSignIn.mockRejectedValue(
        Object.assign(new Error("canceled"), { code: "ERR_REQUEST_CANCELED" }),
      );
      const { result } = await renderSignedIn();

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "ok" });
      expect(mockRequestAccountDeletion).toHaveBeenCalledWith({
        baseUrl: "https://api.drafto.test",
        accessToken: "access-token-abc",
      });
      expect(mockRequestAccountDeletion.mock.calls[0][0]).not.toHaveProperty("appleRevocation");
      expect(mockSupabase.auth.signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
      expect(result.current.session).toBeNull();
    });

    it("keeps the session when the server refuses, even after Apple confirmed", async () => {
      mockRequestAccountDeletion.mockResolvedValue({ status: "failed", httpStatus: 500 });
      const { result } = await renderSignedIn();

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "failed", httpStatus: 500 });
      expect(mockSupabase.auth.signOut).not.toHaveBeenCalled();
      expect(mockDatabase.unsafeResetDatabase).not.toHaveBeenCalled();
    });

    it("never opens Apple's sheet for a user who is not linked to Apple", async () => {
      (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
        data: { session: TEST_SESSION },
      });
      const { result } = await renderSignedIn();

      await act(async () => {
        await result.current.deleteAccount();
      });

      expect(mockAppleSignIn).not.toHaveBeenCalled();
      expect(mockRequestAccountDeletion.mock.calls[0][0]).not.toHaveProperty("appleRevocation");
    });

    it("confirms in the browser on Android, never Apple's sheet, and sends the Services ID code", async () => {
      platformOs.replaceValue("android");
      mockOpenAuthSession.mockImplementationOnce(async (authorizeUrl: string) => {
        const state = decodeURIComponent(/[?&]state=([^&]+)/.exec(authorizeUrl)?.[1] ?? "");
        return {
          type: "success",
          url: buildAppleRevocationDeepLink("android", { code: "relayed-code", state }),
        };
      });
      const { result } = await renderSignedIn();

      await act(async () => {
        await result.current.deleteAccount();
      });

      expect(mockAppleSignIn).not.toHaveBeenCalled();
      expect(mockOpenAuthSession).toHaveBeenCalledTimes(1);
      expect(mockRequestAccountDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          appleRevocation: { authorizationCode: "relayed-code", clientId: "eu.drafto.web.auth" },
        }),
      );
    });

    it("still deletes the account on Android when the user closes Apple's page", async () => {
      platformOs.replaceValue("android");
      mockOpenAuthSession.mockResolvedValueOnce({
        type: "dismiss",
      } as WebBrowser.WebBrowserAuthSessionResult);
      const { result } = await renderSignedIn();

      let outcome: AccountDeletionResult | undefined;
      await act(async () => {
        outcome = await result.current.deleteAccount();
      });

      expect(outcome).toEqual({ status: "ok" });
      expect(mockRequestAccountDeletion.mock.calls[0][0]).not.toHaveProperty("appleRevocation");
    });
  });
});

const RECOVERY_LINK = "drafto://reset-password?code=recovery-code";
/** The implicit-flow shape. The client runs PKCE (ADR-0045), so this is only ever a forgery. */
const FORGED_TOKEN_LINK =
  "drafto://reset-password#access_token=AAA&refresh_token=RRR&type=recovery";
const OAUTH_LINK = "drafto://auth/callback?code=oauth-code";
const EXPIRED_LINK =
  "drafto://reset-password#error_description=Email+link+is+invalid+or+has+expired";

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
    expect(mockSupabase.auth.exchangeCodeForSession as jest.Mock).toHaveBeenCalledWith(
      "recovery-code",
    );
    expect(mockSupabase.auth.setSession as jest.Mock).not.toHaveBeenCalled();
  });

  it("refuses a forged recovery link carrying session tokens", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      linkHandler?.({ url: FORGED_TOKEN_LINK });
    });

    expect(mockSupabase.auth.setSession as jest.Mock).not.toHaveBeenCalled();
    expect(mockSupabase.auth.exchangeCodeForSession as jest.Mock).not.toHaveBeenCalled();
    expect(result.current.recoveryError).toEqual({ key: "native.auth.resetLinkIncomplete" });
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
    expect(mockSupabase.auth.setSession as jest.Mock).not.toHaveBeenCalled();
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
      key: "native.auth.resetLinkInvalid",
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
      data: { session: TEST_SESSION },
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
    const refreshed = { ...TEST_SESSION, access_token: "refreshed-token" };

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
      emitAuthEvent("TOKEN_REFRESHED", { ...TEST_SESSION, access_token: "refreshed-token" });
    });

    expect(result.current.isApproved).toBe(false);
    expect(result.current.isCheckingApproval).toBe(false);
    expect(mockApprovalCache.setCachedApproval).toHaveBeenCalledWith("user-123", false);
  });

  it("keeps an approved user in when the quiet re-check fails", async () => {
    const { result } = await renderSignedIn();

    mockProfileQuery(null, { message: "network down" });
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { ...TEST_SESSION, access_token: "refreshed-token" });
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
    expect(result.current.isApproved).toBe(true);
    expect(mockApprovalCache.setCachedApproval).not.toHaveBeenCalledWith("user-123", false);
  });

  it("still re-checks an unapproved user on their token refresh, picking up an approval", async () => {
    // Waiting on Account not active past a refresh moves the user on without a button press,
    // and a launch-time check that failed offline gets another try.
    mockProfileQuery({ is_approved: false }, null);
    const { result } = await renderSignedIn();
    expect(result.current.isApproved).toBe(false);

    mockProfileQuery({ is_approved: true }, null);
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", { ...TEST_SESSION, access_token: "refreshed-token" });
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
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("checks again after a sign-out and a fresh session for the same user", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("SIGNED_OUT", null);
    });
    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", TEST_SESSION);
    });

    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  /** A profiles query that answers with `result`, whenever that settles. */
  function profileQueryResolving(result: Promise<{ data: unknown; error: unknown }>) {
    return { select: () => ({ eq: () => ({ single: () => result }) }) };
  }

  it("ignores a slower check for an account that was replaced meanwhile", async () => {
    // The login screen stays usable during a check, so a second sign-in can overtake the
    // first one's check. The first result must not decide the second account's screen.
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
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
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
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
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
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
    });

    expect(isAccountDeletedNoticeShown()).toBe(false);
  });
});

describe("AuthProvider — native Google session (PrimeTestLab 11035 M-03)", () => {
  /** Replays an auth event through the listener the provider registered. */
  function emitAuthEvent(event: string, session: unknown) {
    const handler = (mockSupabase.auth.onAuthStateChange as jest.Mock).mock.calls[0][0] as (
      event: string,
      session: unknown,
    ) => void;
    handler(event, session);
  }

  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExpoExtra.apiUrl = "https://api.drafto.test";
    mockApprovalCache.getCachedApproval.mockResolvedValue(null);
    mockApprovalCache.setCachedApproval.mockResolvedValue(undefined);
    mockApprovalCache.clearCachedApproval.mockResolvedValue(undefined);
    mockSyncDatabase.mockResolvedValue({ remoteChangeCount: 0 });
    mockProcessPendingUploads.mockResolvedValue({ uploaded: 0, failed: 0 });
    mockDeleteAllLocalAttachments.mockResolvedValue(undefined);
    (mockSupabase.auth.getSession as jest.Mock).mockResolvedValue({
      data: { session: TEST_SESSION },
    });
    (mockSupabase.auth.signOut as jest.Mock).mockResolvedValue({ error: null });
    mockProfileQuery({ is_approved: true }, null);
    mockRequestAccountDeletion.mockResolvedValue({ status: "ok" });
    mockGoogleSignOut.mockResolvedValue(null);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    clearAccountDeletedNotice();
  });

  async function renderSignedIn() {
    const rendered = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => {
      expect(rendered.result.current.isLoading).toBe(false);
    });
    return rendered;
  }

  /**
   * Has the mocked `supabase.auth.signOut` fire SIGNED_OUT through the provider's listener before
   * it resolves, as supabase-js does for both the `global` and the `local` scope.
   */
  function emitSignedOutOnSignOut() {
    (mockSupabase.auth.signOut as jest.Mock).mockImplementation(async () => {
      emitAuthEvent("SIGNED_OUT", null);
      return { error: null };
    });
  }

  it("PrimeTestLab 11035 M-03: signs out of Google on sign-out, after Supabase", async () => {
    const { result } = await renderSignedIn();
    expect(mockGoogleSignOut).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
    expect((mockSupabase.auth.signOut as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      mockGoogleSignOut.mock.invocationCallOrder[0],
    );
  });

  it("PrimeTestLab 11035 M-03: signs out of Google after an account deletion", async () => {
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
  });

  it("PrimeTestLab 11035 review: signs out of Google once when sign-out also fires SIGNED_OUT", async () => {
    emitSignedOutOnSignOut();
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockSupabase.auth.signOut).toHaveBeenCalledTimes(1);
    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
  });

  it("PrimeTestLab 11035 review: signs out of Google once when a deletion's local sign-out fires SIGNED_OUT", async () => {
    emitSignedOutOnSignOut();
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockSupabase.auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
  });

  it("PrimeTestLab 11035 review: signs out of Google again for the next session's end", async () => {
    emitSignedOutOnSignOut();
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.signOut();
    });
    await act(async () => {
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
    });
    await act(async () => {
      emitAuthEvent("SIGNED_OUT", null);
    });

    expect(mockGoogleSignOut).toHaveBeenCalledTimes(2);
  });

  it("PrimeTestLab 11035 M-03: does not sign out of Google when the deletion did not happen", async () => {
    mockRequestAccountDeletion.mockResolvedValue({ status: "network" });
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.deleteAccount();
    });

    expect(mockGoogleSignOut).not.toHaveBeenCalled();
  });

  it("PrimeTestLab 11035 M-03: signs out of Google when the session ends elsewhere", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("SIGNED_OUT", null);
      // supabase-js can report one session end more than once; Google is signed out once.
      emitAuthEvent("SIGNED_OUT", null);
    });

    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
  });

  it("PrimeTestLab 11035 M-03: leaves Google alone on other auth events", async () => {
    await renderSignedIn();

    await act(async () => {
      emitAuthEvent("TOKEN_REFRESHED", TEST_SESSION);
      emitAuthEvent("SIGNED_IN", TEST_SESSION);
    });

    expect(mockGoogleSignOut).not.toHaveBeenCalled();
  });

  it("PrimeTestLab 11035 M-03: completes sign-out even when Google's sign-out fails", async () => {
    mockGoogleSignOut.mockRejectedValue(new Error("native failure"));
    const { result } = await renderSignedIn();

    await act(async () => {
      await result.current.signOut();
    });

    expect(mockGoogleSignOut).toHaveBeenCalledTimes(1);
    expect(mockDatabase.unsafeResetDatabase).toHaveBeenCalled();
    expect(result.current.session).toBeNull();
  });
});
