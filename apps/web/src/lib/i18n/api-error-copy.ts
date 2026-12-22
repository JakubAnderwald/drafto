import {
  FILE_EMPTY_MESSAGE,
  FILE_TOO_LARGE_MESSAGE,
  MAX_FILE_SIZE_MB,
  type Translator,
} from "@drafto/shared";
import {
  EXPORT_MAX_NOTES,
  EXPORT_MAX_TOTAL_MB,
  EXPORT_TOO_LARGE_MESSAGE,
  EXPORT_TOO_MANY_NOTES_MESSAGE,
} from "@/lib/api/export-types";

/** The API's own error texts that have a translation. The API itself always answers in English. */
const KNOWN_API_ERRORS: ReadonlyMap<string, (i18n: Translator) => string> = new Map([
  ["Unauthorized", ({ t }) => t("errors.sessionExpired")],
  [FILE_EMPTY_MESSAGE, ({ t }) => t("errors.fileEmpty")],
  [FILE_TOO_LARGE_MESSAGE, ({ t }) => t("errors.fileTooLarge", { limit: MAX_FILE_SIZE_MB })],
  ["File not found in storage — upload may have failed", ({ t }) => t("errors.fileMissing")],
  ["Title must be a string of at most 255 characters", ({ t }) => t("errors.titleTooLong")],
  ["Note not found", ({ t }) => t("errors.noteNotFound")],
  ["Notebook not found", ({ t }) => t("errors.notebookNotFound")],
  ["Selected notebooks contain no notes", ({ t }) => t("errors.exportNoNotes")],
  [EXPORT_TOO_MANY_NOTES_MESSAGE, ({ t }) => t("export.tooManyNotes", { limit: EXPORT_MAX_NOTES })],
  [EXPORT_TOO_LARGE_MESSAGE, ({ t }) => t("export.tooLarge", { limit: EXPORT_MAX_TOTAL_MB })],
] satisfies [string, (i18n: Translator) => string][]);

function errorText(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const { error } = body as { error?: unknown };
  return typeof error === "string" && error !== "" ? error : null;
}

/**
 * What to show for a failed API call. English readers see the API's own text. Others see its
 * translation when it has one, and otherwise `fallback`, which says what failed. `fallback` is
 * already translated.
 */
export function describeApiError(body: unknown, fallback: string, i18n: Translator): string {
  const text = errorText(body);
  if (text === null) return fallback;
  if (i18n.locale === "en") return text;
  return KNOWN_API_ERRORS.get(text)?.(i18n) ?? fallback;
}
