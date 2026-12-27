"use client";

import { useContext } from "react";
import type { Translator } from "@drafto/shared";
import { LanguageContext } from "@/components/i18n/language-provider";

/**
 * Texts in the user's language: `const { t } = useTranslation()`. The object is stable until the
 * language changes, and the shared copy helpers take it whole (`describeAuthError(error, i18n)`).
 */
export function useTranslation(): Translator {
  return useContext(LanguageContext).translator;
}
