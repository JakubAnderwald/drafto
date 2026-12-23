"use client";

import { useCallback, useContext } from "react";
import { useRouter } from "next/navigation";
import type { LanguagePreference } from "@drafto/shared";
import { LanguageContext } from "@/components/i18n/language-provider";
import { storeLanguageCookie } from "@/lib/i18n/language-cookie";
import { saveLanguage } from "@/lib/i18n/save-language";

/**
 * The language picked in Settings, and how to change it. The choice is a cookie, so the server
 * renders the right language; refreshing the route brings the new texts without a reload, and
 * open edits stay. It is also saved on the account, for emails.
 */
export function useLanguagePreference() {
  const { preference } = useContext(LanguageContext);
  const router = useRouter();

  const setPreference = useCallback(
    (next: LanguagePreference) => {
      storeLanguageCookie(next);
      router.refresh();
      void saveLanguage(next);
    },
    [router],
  );

  return { preference, setPreference } as const;
}
