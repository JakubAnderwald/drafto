import {
  ContentQuotaError,
  StorageQuotaError,
  contentFullMessage,
  englishTranslator,
  storageFullMessage,
  type Translator,
} from "@drafto/shared";
import { describeApiError } from "@/lib/i18n/api-error-copy";

/**
 * An import failure the user reads. Its `message` is English, for logs and Sentry; `describe`
 * gives the text to show in the user's language.
 */
export class ImportError extends Error {
  constructor(readonly describe: (i18n: Translator) => string) {
    super(describe(englishTranslator));
  }
}

/**
 * What to show for anything an import throws. An error without a translation, such as the
 * browser's own "Failed to fetch", keeps its text in English and otherwise reads as `fallback`,
 * which is already translated.
 */
export function describeImportError(err: unknown, fallback: string, i18n: Translator): string {
  if (err instanceof ImportError) return err.describe(i18n);
  if (err instanceof StorageQuotaError) {
    return storageFullMessage(err.usage?.usedBytes, err.usage?.quotaBytes, i18n);
  }
  if (err instanceof ContentQuotaError) {
    return contentFullMessage(err.usage?.usedBytes, err.usage?.quotaBytes, i18n);
  }
  return describeApiError(err instanceof Error ? { error: err.message } : null, fallback, i18n);
}
