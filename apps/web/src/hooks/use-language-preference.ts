"use client";

import { useCallback, useContext } from "react";
import { useRouter } from "next/navigation";
import type { LanguagePreference } from "@drafto/shared";
import { LanguageContext } from "@/components/i18n/language-provider";
import { languageCookie } from "@/lib/i18n/config";

/**
 * The language picked in Settings, and how to change it. The choice is a cookie, so the server
 * renders the right language; refreshing the route brings the new texts without a reload, and
 * open edits stay.
 */
export function useLanguagePreference() {
  const { preference } = useContext(LanguageContext);
  const router = useRouter();

  const setPreference = useCallback(
    (next: LanguagePreference) => {
      document.cookie = languageCookie(next, window.location.protocol === "https:");
      router.refresh();
    },
    [router],
  );

  return { preference, setPreference } as const;
}
