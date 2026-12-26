import { createContext, useContext, useEffect, useRef, useState, useCallback } from "react";
import { Linking } from "react-native";
import type { Session, User } from "@supabase/supabase-js";
import {
  requestAccountDeletion,
  withTimeout,
  type AccountDeletionResult,
  type AppleRevocationGrant,
} from "@drafto/shared";
import type { UserMessage } from "@drafto/shared/i18n/user-message";

import { database } from "@/db";
import { syncDatabase, resetSyncState } from "@/db/sync";
import { clearAccountDeletedNotice, reportAccountDeleted } from "@/lib/account-deleted-notice";
import { getCachedApproval, setCachedApproval, clearCachedApproval } from "@/lib/approval-cache";
import { createRecoveryLinkHandler } from "@/lib/auth-recovery";
import { apiUrl } from "@/lib/config";
import { deleteAllLocalAttachments, processPendingUploads } from "@/lib/data";
import { supabase } from "@/lib/supabase";

/** Max time to wait for the pre-sign-out flush before proceeding to reset. */
const FINAL_SYNC_TIMEOUT_MS = 10_000;

/**
 * Best-effort flush of unsynced local changes while the session is still valid.
 * Attachment uploads and metadata sync are independent — an upload failure must
 * not stop the metadata push.
 */
async function flushPendingChanges(): Promise<void> {
  try {
    await processPendingUploads();
  } catch (error) {
    console.warn("Attachment upload before sign-out failed:", error);
  }
  await syncDatabase(database);
}

export interface SignOutOptions {
  /**
   * Skip the best-effort flush before the local wipe. For a caller that has just synced and
   * counted what is left itself, where a second attempt would only repeat a known result.
   */
  skipFinalSync?: boolean;
}

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  isApproved: boolean;
  isLoading: boolean;
  isCheckingApproval: boolean;
  /**
   * True from the moment a password-recovery deep link is recognised until the
   * new password is saved (or the user backs out). A recovery link produces a
   * real session, so without this flag the route guard would drop the user into
   * the app — or the approval screen — and the reset screen would be
   * unreachable.
   */
  isRecovering: boolean;
  /** Why a recovery link could not be used (expired, already consumed, malformed). */
  recoveryError: UserMessage | null;
  /** Leaves recovery mode; called once the password has actually been changed. */
  endRecovery: () => void;
  signOut: (options?: SignOutOptions) => Promise<void>;
  /**
   * Permanently deletes the signed-in user's account on the server. Only an `ok`
   * result signs out and wipes local data; any other result leaves the session
   * and the local database untouched so the user can retry.
   *
   * `appleRevocation` is the code an Apple-linked user got from Apple's browser step;
   * the server revokes it once the account is gone. `confirmedUserId` is the user who
   * started that step: if the session switched meanwhile (a password-recovery link, a
   * sign-in), nothing is deleted and the result is `unauthorized`.
   */
  deleteAccount: (
    appleRevocation?: AppleRevocationGrant,
    confirmedUserId?: string,
  ) => Promise<AccountDeletionResult>;
  refreshApprovalStatus: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [isApproved, setIsApproved] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isCheckingApproval, setIsCheckingApproval] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<UserMessage | null>(null);
  // The user the last approval check found approved. Their hourly token refresh re-checks
  // quietly (recheckApproval), without putting the approval gate back in flight, so a
  // suspension (ADR 0094) reaches a session that is already open. An inactive user gets a
  // full check on refresh, which picks up a reactivation (or retries a check that failed
  // offline) without them pressing "Check again".
  const approvedUserIdRef = useRef<string | null>(null);
  // Bumped by every approval check and by every session end. Only the latest check may decide
  // approval: a slow check for an account that was signed out or replaced meanwhile (e.g. a
  // second sign-in from the still-visible login screen) must not route the new session.
  const approvalCheckRef = useRef(0);

  /** Drops any approval check in flight; for a session that just ended. */
  const abandonApprovalCheck = useCallback(() => {
    approvalCheckRef.current += 1;
    approvedUserIdRef.current = null;
    setIsCheckingApproval(false);
  }, []);

  const startRecovery = useCallback(() => {
    setIsRecovering(true);
    setRecoveryError(null);
  }, []);

  const failRecovery = useCallback((message: UserMessage) => {
    setIsRecovering(true);
    setRecoveryError(message);
  }, []);

  const endRecovery = useCallback(() => {
    setIsRecovering(false);
    setRecoveryError(null);
  }, []);

  const checkApproval = useCallback(async (userId: string): Promise<boolean> => {
    const check = ++approvalCheckRef.current;
    const isLatest = () => check === approvalCheckRef.current;
    const settle = (approved: boolean) => {
      if (!isLatest()) return;
      approvedUserIdRef.current = approved ? userId : null;
      setIsApproved(approved);
    };

    setIsCheckingApproval(true);
    try {
      const { data: profile, error } = await supabase
        .from("profiles")
        .select("is_approved")
        .eq("id", userId)
        .single();

      if (error) {
        // Network failure — fall back to cached approval status
        let approved = false;
        try {
          const cached = await getCachedApproval(userId);
          approved = cached === true;
        } catch {
          // Storage unavailable — default to not approved
        }
        settle(approved);
        return approved;
      }

      const approved = profile?.is_approved === true;
      settle(approved);
      try {
        await setCachedApproval(userId, approved);
      } catch {
        // Cache write failed — non-fatal
      }
      return approved;
    } finally {
      if (isLatest()) setIsCheckingApproval(false);
    }
  }, []);

  /**
   * The approved user's quiet re-check on a token refresh. Unlike checkApproval it never sets
   * isCheckingApproval, so the open screen stays exactly where it is, and it acts only on a
   * definite "not active" from the server: a failed query changes nothing, since RLS still
   * guards the data. A full check that starts meanwhile, or a session end, wins.
   */
  const recheckApproval = useCallback(async (userId: string): Promise<void> => {
    const check = approvalCheckRef.current;
    let stillActive = true;
    try {
      const { data: profile, error } = await supabase
        .from("profiles")
        .select("is_approved")
        .eq("id", userId)
        .single();
      stillActive = Boolean(error) || profile?.is_approved === true;
    } catch {
      // Offline or a transport failure: keep the user where they are.
    }
    if (stillActive) return;
    if (check !== approvalCheckRef.current || approvedUserIdRef.current !== userId) return;
    approvedUserIdRef.current = null;
    setIsApproved(false);
    try {
      await setCachedApproval(userId, false);
    } catch {
      // Cache write failed — non-fatal
    }
  }, []);

  const refreshApprovalStatus = useCallback(async (): Promise<boolean> => {
    if (session?.user) {
      return checkApproval(session.user.id);
    }
    return false;
  }, [session?.user, checkApproval]);

  /**
   * Clears the in-memory session and wipes everything this account left on the
   * device. Runs after the Supabase session has been ended, on both sign-out and
   * account deletion, so both give the same cross-account guarantees. Each step
   * is best-effort so one failure can't skip the others.
   */
  const resetLocalSession = useCallback(
    async (userId: string | undefined) => {
      abandonApprovalCheck();
      setSession(null);
      setIsApproved(false);
      setIsRecovering(false);
      setRecoveryError(null);
      if (userId) {
        // Best-effort: a cache-clear failure must not skip the sync invalidation,
        // database reset, and attachment wipe below — those are the actual
        // cross-account guarantees — nor reject out of the caller.
        try {
          await clearCachedApproval(userId);
        } catch (error) {
          console.error("Failed to clear cached approval on sign-out:", error);
        }
      }

      // Invalidate any in-flight sync (e.g. a pre-sign-out flush that timed out but
      // is still running) so the next signed-in user starts a fresh sync instead
      // of coalescing onto this session's — which could otherwise write this
      // user's pulled records into the freshly-reset database below.
      resetSyncState();

      // Wipe the offline cache so a different account/environment starts clean and
      // stale notes can't carry across logins. Best-effort: a reset failure must
      // not block sign-out.
      try {
        await database.write(() => database.unsafeResetDatabase());
      } catch (error) {
        console.error("Failed to reset local database on sign-out:", error);
      }

      // Delete locally cached attachment files so they can't leak to the next
      // account. Best-effort: file-deletion failures must not block sign-out.
      try {
        await deleteAllLocalAttachments();
      } catch (error) {
        console.error("Failed to delete local attachments on sign-out:", error);
      }
    },
    [abandonApprovalCheck],
  );

  const signOut = useCallback(
    async (options?: SignOutOptions) => {
      const userId = session?.user?.id;

      // Best-effort: flush unsynced local changes while the session is still valid.
      // A failed, offline, or slow sync must never block sign-out, so it is bounded
      // by a timeout and its errors are swallowed.
      if (!options?.skipFinalSync) {
        const settled = await withTimeout(
          flushPendingChanges().then(
            () => true,
            (error: unknown) => {
              console.warn("Final sync before sign-out failed:", error);
              return true;
            },
          ),
          FINAL_SYNC_TIMEOUT_MS,
          false,
        );
        if (!settled) console.warn("Final sync before sign-out timed out");
      }

      await supabase.auth.signOut();
      await resetLocalSession(userId);
    },
    [session?.user?.id, resetLocalSession],
  );

  const deleteAccount = useCallback(
    async (
      appleRevocation?: AppleRevocationGrant,
      confirmedUserId?: string,
    ): Promise<AccountDeletionResult> => {
      // Ask the client rather than React state: getSession() refreshes an expiring
      // access token, so the server receives one it will still accept. Apple's browser
      // step can stay open a while, so this read comes after it.
      const {
        data: { session: currentSession },
      } = await supabase.auth.getSession();
      const accessToken = currentSession?.access_token;
      if (!accessToken) return { status: "unauthorized" };
      // Only the account that confirmed with Apple may be deleted.
      if (confirmedUserId !== undefined && currentSession.user.id !== confirmedUserId) {
        return { status: "unauthorized" };
      }

      const result = await requestAccountDeletion({
        baseUrl: apiUrl,
        accessToken,
        ...(appleRevocation ? { appleRevocation } : {}),
      });
      if (result.status !== "ok") return result;

      // Set before the session clears, so the login screen the navigator shows next already
      // carries the confirmation.
      reportAccountDeleted();

      // No pre-sign-out flush: the account and every server row are already gone,
      // so a sync would only fail and stall for up to FINAL_SYNC_TIMEOUT_MS.
      // Unsynced local edits are discarded on purpose. Local scope: deleteUser has
      // already ended the server sessions, so only this device's stored session
      // needs clearing; a global sign-out would ask the server to revoke every
      // session of a user that no longer exists. Best-effort — the account is gone
      // either way, so a failure here must not skip the local wipe below.
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch (error) {
        console.error("Local sign-out after account deletion failed:", error);
      }
      await resetLocalSession(currentSession.user.id);
      return result;
    },
    [resetLocalSession],
  );

  // Password-recovery deep links. The flag has to flip the moment the link is
  // recognised — before the session lands — or the guard would route the user
  // into the app during the round-trip and the reset screen would never render.
  // The initial URL and later `url` events share one handler so their Supabase
  // session changes are serialized rather than racing each other.
  useEffect(() => {
    const recoveryLinks = createRecoveryLinkHandler({
      onRecoveryDetected: startRecovery,
      onRecoveryError: failRecovery,
    });

    const subscription = Linking.addEventListener("url", ({ url }) => recoveryLinks.handle(url));
    Linking.getInitialURL()
      .then((url) => {
        if (url) recoveryLinks.handle(url);
      })
      .catch((error) => {
        console.error("Failed to read the initial deep link:", error);
      });

    return () => {
      recoveryLinks.cancel();
      subscription.remove();
    };
  }, [startRecovery, failRecovery]);

  useEffect(() => {
    let mounted = true;

    supabase.auth
      .getSession()
      .then(({ data: { session: initialSession } }) => {
        if (!mounted) return;
        setSession(initialSession);
        if (initialSession?.user) {
          checkApproval(initialSession.user.id).finally(() => {
            if (mounted) setIsLoading(false);
          });
        } else {
          setIsLoading(false);
        }
      })
      .catch((error) => {
        console.error("Failed to get session:", error);
        if (mounted) setIsLoading(false);
      });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!mounted) return;

      // The deep-link handler above is what holds the reset screen: it flips the
      // flag the moment a recovery link arrives, before the exchange. Desktop now
      // installs the same supabase-js as mobile, which also emits PASSWORD_RECOVERY
      // for a recovery code. Builds before #558 shipped auth-js 2.101.1, which
      // emits SIGNED_IN instead, so on those this branch never fired.
      if (event === "PASSWORD_RECOVERY") {
        startRecovery();
      }

      // A new sign-in makes an earlier "account deleted" confirmation stale.
      if (event === "SIGNED_IN") {
        clearAccountDeletedNotice();
      }

      setSession(newSession);
      if (!newSession?.user) {
        abandonApprovalCheck();
        setIsApproved(false);
        return;
      }
      // An approved user's hourly token refresh re-checks quietly, under whatever screen is
      // open; an inactive one gets the full check (see approvedUserIdRef).
      if (event === "TOKEN_REFRESHED" && newSession.user.id === approvedUserIdRef.current) {
        void recheckApproval(newSession.user.id);
        return;
      }
      checkApproval(newSession.user.id);
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [checkApproval, recheckApproval, startRecovery, abandonApprovalCheck]);

  return (
    <AuthContext.Provider
      value={{
        user: session?.user ?? null,
        session,
        isApproved,
        isLoading,
        isCheckingApproval,
        isRecovering,
        recoveryError,
        endRecovery,
        signOut,
        deleteAccount,
        refreshApprovalStatus,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
