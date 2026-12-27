import { Settings } from "react-native";
import {
  isLanguagePreference,
  localeFromTags,
  type LanguagePreference,
  type Locale,
} from "@drafto/shared";

// A launch argument overrides the stored value: `open -a Drafto --args -drafto_language_preference en`.
// The scripts that find elements by their English labels start the app this way.
const STORAGE_KEY = "drafto_language_preference";
// The Mac's languages in order, or only the app's own when one is set for it in System Settings.
const SYSTEM_LANGUAGES_KEY = "AppleLanguages";

/**
 * The language picked in the app menu, or "system" when none was picked. Read synchronously from
 * the app's user defaults, so the first frame and the menu bar are already in the right language.
 */
export function readLanguagePreference(): LanguagePreference {
  const stored: unknown = Settings.get(STORAGE_KEY);
  return isLanguagePreference(stored) ? stored : "system";
}

/** Keeps the choice for the next launch. */
export function storeLanguagePreference(preference: LanguagePreference): void {
  Settings.set({ [STORAGE_KEY]: preference });
}

/** The first of the Mac's languages Drafto has. macOS applies a change when the app restarts. */
export function readSystemLocale(): Locale {
  const tags: unknown = Settings.get(SYSTEM_LANGUAGES_KEY);
  return localeFromTags(Array.isArray(tags) ? tags.filter((tag) => typeof tag === "string") : []);
}
