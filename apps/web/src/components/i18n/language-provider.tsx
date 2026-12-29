"use client";

import { createContext, useMemo, type ReactNode } from "react";
import {
  createTranslator,
  englishTranslator,
  type LanguagePreference,
  type Locale,
  type Messages,
  type Translator,
} from "@drafto/shared";

export interface Language {
  translator: Translator;
  /** What the user picked in Settings. */
  preference: LanguagePreference;
}

/** English until a provider says otherwise, so a component renders on its own in a test. */
export const LanguageContext = createContext<Language>({
  translator: englishTranslator,
  preference: "system",
});

export interface LanguageProviderProps {
  /** Resolved on the server. Never read from `navigator`, or hydration could disagree with it. */
  locale: Locale;
  /** The locale's messages. Left out for English, which is in the bundle. */
  messages?: Messages;
  preference: LanguagePreference;
  children: ReactNode;
}

export function LanguageProvider({
  locale,
  messages,
  preference,
  children,
}: Readonly<LanguageProviderProps>) {
  const language = useMemo<Language>(
    () => ({
      translator: messages ? createTranslator(locale, messages) : englishTranslator,
      preference,
    }),
    [locale, messages, preference],
  );
  return <LanguageContext value={language}>{children}</LanguageContext>;
}
