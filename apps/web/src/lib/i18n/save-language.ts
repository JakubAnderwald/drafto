import { localeFromTags, type LanguagePreference, type Locale } from "@drafto/shared";
import { savedLanguageData } from "@/lib/i18n/saved-language";
import { reportError } from "@/lib/report-error";

/** The language a choice stands for in this browser. */
export function chosenLocale(preference: LanguagePreference): Locale {
  return preference === "system" ? localeFromTags(navigator.languages) : preference;
}

/** Whether this browser holds a Supabase session. Its cookies are named `sb-…`. */
export function hasSessionCookie(): boolean {
  return /(?:^|;\s*)sb-/.test(document.cookie);
}

/**
 * Saves the language on the signed-in user's account, so emails arrive in it. Does nothing when
 * signed out. A failure is reported and not thrown: the page's own language is in a cookie.
 */
export async function saveLanguage(preference: LanguagePreference): Promise<void> {
  if (!hasSessionCookie()) return;
  try {
    // Loaded on demand, so the public pages don't ship the Supabase client to signed-out visitors.
    const { createClient } = await import("@/lib/supabase/client");
    const { error } = await createClient().auth.updateUser({
      data: savedLanguageData(chosenLocale(preference)),
    });
    if (error) reportError(error, "i18n:save-language", { level: "warning" });
  } catch (err) {
    reportError(err, "i18n:save-language", { level: "warning" });
  }
}
