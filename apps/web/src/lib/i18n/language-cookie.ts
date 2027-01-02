import type { LanguagePreference } from "@drafto/shared";
import { languageCookie } from "@/lib/i18n/config";

/** Remembers a language choice in this browser. */
export function storeLanguageCookie(preference: LanguagePreference): void {
  document.cookie = languageCookie(preference, window.location.protocol === "https:");
}
