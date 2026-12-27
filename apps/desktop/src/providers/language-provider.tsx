import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { LanguagePreference, Locale } from "@drafto/shared";
import {
  englishNativeTranslator,
  nativeTranslator,
  type NativeTranslator,
} from "@drafto/shared/i18n/native";

import {
  readLanguagePreference,
  readSystemLocale,
  storeLanguagePreference,
} from "@/lib/language-preference";

interface LanguageContextValue {
  translator: NativeTranslator;
  /** What the user picked in the app menu. */
  preference: LanguagePreference;
  /** Applies and stores a choice, and returns the language it stands for on this Mac. */
  setPreference: (preference: LanguagePreference) => Locale;
}

/** English until a provider says otherwise, so a component renders on its own in a test. */
const LanguageContext = createContext<LanguageContextValue>({
  translator: englishNativeTranslator,
  preference: "system",
  setPreference: () => englishNativeTranslator.locale,
});

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [systemLocale] = useState(readSystemLocale);
  const [preference, setPreferenceState] = useState(readLanguagePreference);

  const setPreference = useCallback(
    (next: LanguagePreference): Locale => {
      setPreferenceState(next);
      storeLanguagePreference(next);
      return next === "system" ? systemLocale : next;
    },
    [systemLocale],
  );

  const locale = preference === "system" ? systemLocale : preference;
  const value = useMemo(
    () => ({ translator: nativeTranslator(locale), preference, setPreference }),
    [locale, preference, setPreference],
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
  return useContext(LanguageContext);
}
