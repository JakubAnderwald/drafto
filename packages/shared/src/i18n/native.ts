import type { Locale } from "./locale";
import type { MessageKey } from "./messages/en";
import { native as nativeEn } from "./messages/en/native";
import { native as nativePl } from "./messages/pl/native";
import { pl } from "./messages/pl";
import {
  createAppTranslator,
  type AppMessageKey,
  type AppTranslator,
  type PlainAppMessageKey,
  type PlainMessageKey,
} from "./translator";

/**
 * The native apps' texts: the shared catalogue plus their own. Both languages are in the app, so
 * a language works offline from the first launch. Never import this from the web.
 */
export type NativeTranslator = AppTranslator<typeof nativeEn>;

/** Any key the apps can show. */
export type NativeMessageKey = MessageKey | AppMessageKey<typeof nativeEn>;

/** One whose message takes no parameters, for code that picks a key at run time. */
export type PlainNativeMessageKey = PlainMessageKey | PlainAppMessageKey<typeof nativeEn>;

const TRANSLATORS: Readonly<Record<Locale, NativeTranslator>> = {
  en: createAppTranslator("en", {}, nativeEn),
  pl: createAppTranslator("pl", { ...pl, ...nativePl }, nativeEn),
};

/** The same object for a language every time, so it can sit in a dependency list. */
export function nativeTranslator(locale: Locale): NativeTranslator {
  return TRANSLATORS[locale];
}

export const englishNativeTranslator: NativeTranslator = TRANSLATORS.en;
