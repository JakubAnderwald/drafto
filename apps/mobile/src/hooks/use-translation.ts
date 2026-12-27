import type { NativeTranslator } from "@drafto/shared/i18n/native";

import { useLanguage } from "@/providers/language-provider";

/**
 * Texts in the user's language: `const { t } = useTranslation()`. The object is stable until the
 * language changes, and the shared copy helpers take it whole (`describeAuthError(error, i18n)`).
 */
export function useTranslation(): NativeTranslator {
  return useLanguage().translator;
}
