import { englishTranslator } from "@drafto/shared";

export interface ExportEvernoteRequest {
  notebookIds: string[];
}

export interface ExportNotebookSummary {
  id: string;
  name: string;
  noteCount: number;
}

export interface ExportNotebookListResponse {
  notebooks: ExportNotebookSummary[];
}

/** Hard cap on the total bytes (raw attachment bytes) we'll assemble in one export. */
export const EXPORT_MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB

/** Hard cap on the number of notes per export — keeps the response time bounded. */
export const EXPORT_MAX_NOTES = 1000;

export const EXPORT_MAX_TOTAL_MB = Math.round(EXPORT_MAX_TOTAL_BYTES / (1024 * 1024));

/** The API's answers when an export is over a limit. The dialog recognises them to translate. */
export const EXPORT_TOO_MANY_NOTES_MESSAGE = englishTranslator.t("export.tooManyNotes", {
  limit: EXPORT_MAX_NOTES,
});
export const EXPORT_TOO_LARGE_MESSAGE = englishTranslator.t("export.tooLarge", {
  limit: EXPORT_MAX_TOTAL_MB,
});
