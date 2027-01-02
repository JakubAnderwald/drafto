import { useCallback, useEffect } from "react";
import type { LanguagePreference } from "@drafto/shared";

import { useNetworkStatus } from "@/hooks/use-network-status";
import { markLanguagePending, saveAccountLanguage } from "@/lib/save-language";
import { useAuth } from "@/providers/auth-provider";
import { useLanguage } from "@/providers/language-provider";

/** Sends the app's language to the account at launch, at sign-in and when a connection returns. */
export function useAccountLanguageSync(): void {
  const { user, isRecovering } = useAuth();
  const { translator } = useLanguage();
  const { isConnected, isInternetReachable } = useNetworkStatus();
  // A recovery link's session is only for setting a password.
  const userId = isRecovering ? undefined : user?.id;
  const isOnline = isConnected && isInternetReachable !== false;
  const { locale } = translator;

  useEffect(() => {
    if (userId && isOnline) void saveAccountLanguage(userId, locale);
  }, [userId, isOnline, locale]);
}

/** Applies a choice at once and saves it on the account, now or on the next connection. */
export function useChooseLanguage(): (preference: LanguagePreference) => void {
  const { user } = useAuth();
  const { setPreference } = useLanguage();
  const userId = user?.id;

  return useCallback(
    (preference) => {
      const locale = setPreference(preference);
      if (!userId) return;
      markLanguagePending(userId, locale);
      void saveAccountLanguage(userId, locale);
    },
    [setPreference, userId],
  );
}
