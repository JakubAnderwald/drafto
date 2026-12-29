import * as SecureStore from "expo-secure-store";
import { isLanguagePreference, type LanguagePreference } from "@drafto/shared";

const STORAGE_KEY = "drafto_language_preference";

/**
 * The language picked in Settings, or "system" when none was picked or it can't be read. Read
 * synchronously, so the first frame is already in the right language.
 */
export function readLanguagePreference(): LanguagePreference {
  try {
    const stored = SecureStore.getItem(STORAGE_KEY);
    return isLanguagePreference(stored) ? stored : "system";
  } catch (error) {
    console.warn("[language] Could not read the saved language:", error);
    return "system";
  }
}

/** Keeps the choice for the next launch. A failure leaves it in effect until the app closes. */
export function storeLanguagePreference(preference: LanguagePreference): void {
  try {
    SecureStore.setItem(STORAGE_KEY, preference);
  } catch (error) {
    console.warn("[language] Could not save the language:", error);
  }
}
