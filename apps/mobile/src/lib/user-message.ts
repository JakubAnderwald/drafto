import {
  englishNativeTranslator,
  type NativeTranslator,
  type PlainNativeMessageKey,
} from "@drafto/shared/i18n/native";

/** A text decided away from any screen and shown later, in the language the app has by then. */
export interface UserMessage {
  key: PlainNativeMessageKey;
  /** Supabase's or the system's own words. They are English, so only English readers see them. */
  detail?: string;
}

export function userMessageText({ key, detail }: UserMessage, i18n: NativeTranslator): string {
  return i18n.locale === "en" && detail ? detail : i18n.t(key);
}

/** An error whose text is Drafto's own, so it exists in every language. `message` is English. */
export class LocalizedError extends Error {
  constructor(readonly describe: (i18n: NativeTranslator) => string) {
    super(describe(englishNativeTranslator));
    this.name = "LocalizedError";
  }
}

/** What to show for a caught error; `fallback` is the text when it has none for this reader. */
export function errorText(
  error: unknown,
  fallback: PlainNativeMessageKey,
  i18n: NativeTranslator,
): string {
  if (error instanceof LocalizedError) return error.describe(i18n);
  const detail = error instanceof Error ? error.message : undefined;
  return userMessageText({ key: fallback, detail }, i18n);
}
