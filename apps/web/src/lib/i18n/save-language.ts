import { localeFromTags, type LanguagePreference, type Locale } from "@drafto/shared";
import { savedLanguageData } from "@/lib/i18n/saved-language";
import { reportError } from "@/lib/report-error";

/** The language a choice stands for in this browser. */
export function chosenLocale(preference: LanguagePreference): Locale {
  return preference === "system" ? localeFromTags(navigator.languages) : preference;
}

/**
 * Whether this browser holds a Supabase session: `sb-<project>-auth-token`, or its chunks `.0`,
 * `.1`…. A signed-out visitor waiting for a sign-up or password-reset email has only
 * `sb-<project>-auth-token-code-verifier`, which doesn't count.
 */
export function hasSessionCookie(): boolean {
  return /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=/.test(document.cookie);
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
    const { auth } = createClient();
    // Without a session `updateUser()` fails, and a failure deletes the code verifier that a
    // password-reset or sign-up link needs. The cookie can outlive the session, so ask first.
    const { data } = await auth.getSession();
    if (!data.session) return;
    const { error } = await auth.updateUser({
      data: savedLanguageData(chosenLocale(preference)),
    });
    if (error) reportError(error, "i18n:save-language", { level: "warning" });
  } catch (err) {
    reportError(err, "i18n:save-language", { level: "warning" });
  }
}
