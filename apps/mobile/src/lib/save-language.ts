import * as SecureStore from "expo-secure-store";
import { hasSavedLanguage, isLocale, savedLanguageData, type Locale } from "@drafto/shared";

import { supabase } from "@/lib/supabase";

// One entry per account, so a choice made offline by one user is never sent for another.
const pendingKey = (userId: string) => `drafto_language_pending_${userId}`;

/** Remembers a choice until the account has it, so one made offline survives a restart. */
export function markLanguagePending(userId: string, locale: Locale): void {
  try {
    SecureStore.setItem(pendingKey(userId), locale);
  } catch (error) {
    console.warn("[language] Could not keep the choice for the account:", error);
  }
}

function readPendingLanguage(userId: string): Locale | null {
  const stored = SecureStore.getItem(pendingKey(userId));
  return isLocale(stored) ? stored : null;
}

// Resolves when every save so far has ended. It never rejects, because `save()` never throws.
let lastSave: Promise<void> = Promise.resolve();

/**
 * Brings the account's language, which its emails use, in line with the app: sends a choice that
 * is still pending, or gives an account without a language the app's own. An account that has one
 * keeps it. Saves run one at a time, because Supabase's client doesn't order them and the last
 * choice has to win. Never call this from an `onAuthStateChange` listener: the client waits for
 * its listeners, so they would wait for each other.
 */
export function saveAccountLanguage(userId: string, appLocale: Locale): Promise<void> {
  lastSave = lastSave.then(() => save(userId, appLocale));
  return lastSave;
}

async function save(userId: string, appLocale: Locale): Promise<void> {
  try {
    // Without a session `updateUser()` fails, and that failure deletes the code verifier a
    // password-reset link needs. The account may also have changed since this save was queued.
    const { data, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) throw sessionError;
    if (data.session?.user.id !== userId) return;

    const pending = readPendingLanguage(userId);
    if (!pending) {
      if (hasSavedLanguage(data.session.user.user_metadata)) return;
      // The stored session can be older than a choice made on another device.
      const { data: fresh, error } = await supabase.auth.getUser();
      if (error) throw error;
      if (hasSavedLanguage(fresh.user.user_metadata)) return;
    }

    const { error } = await supabase.auth.updateUser({
      data: savedLanguageData(pending ?? appLocale),
    });
    if (error) throw error;
    // A choice made while this one was on its way stays pending for the save queued after it.
    if (pending && readPendingLanguage(userId) === pending) {
      await SecureStore.deleteItemAsync(pendingKey(userId));
    }
  } catch (error) {
    console.warn("[language] Could not save the language on the account:", error);
  }
}
