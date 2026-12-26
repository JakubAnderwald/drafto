import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { useLocales } from "expo-localization";
import { localeFromTags, type LanguagePreference, type Locale } from "@drafto/shared";
import {
  englishNativeTranslator,
  nativeTranslator,
  type NativeTranslator,
} from "@drafto/shared/i18n/native";

import { readLanguagePreference, storeLanguagePreference } from "@/lib/language-preference";

interface LanguageContextValue {
  translator: NativeTranslator;
  /** What the user picked in Settings. */
  preference: LanguagePreference;
  /** Applies and stores a choice, and returns the language it stands for on this device. */
  setPreference: (preference: LanguagePreference) => Locale;
}

/** English until a provider says otherwise, so a component renders on its own in a test. */
const LanguageContext = createContext<LanguageContextValue>({
  translator: englishNativeTranslator,
  preference: "system",
  setPreference: () => englishNativeTranslator.locale,
});

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  // The device's languages, or the app's own from the system settings; follows a change.
  const locales = useLocales();
  const deviceLocale = localeFromTags(locales.map(({ languageTag }) => languageTag));
  const [preference, setPreferenceState] = useState(readLanguagePreference);

  const setPreference = useCallback(
    (next: LanguagePreference): Locale => {
      setPreferenceState(next);
      storeLanguagePreference(next);
      return next === "system" ? deviceLocale : next;
    },
    [deviceLocale],
  );

  const locale = preference === "system" ? deviceLocale : preference;
  const value = useMemo(
    () => ({ translator: nativeTranslator(locale), preference, setPreference }),
    [locale, preference, setPreference],
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
  return useContext(LanguageContext);
}
