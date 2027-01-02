import { englishTranslator, type Translator } from "../i18n/translator";

/**
 * The title a note has until someone names it. New notes are inserted with it and
 * it is the `notes.title` column default, so other platforms and MCP clients see a
 * readable title even for a note nobody has touched. Always English in the database;
 * `displayNoteTitle` translates it on screen.
 */
export const DEFAULT_NOTE_TITLE = "Untitled";

/** Every stored title that `displayNoteTitle` shows as "no title": the default and a blank one. */
export const UNTITLED_STORED_TITLES: readonly string[] = [DEFAULT_NOTE_TITLE, ""];

/**
 * What the title input shows for a stored title. The default reads as "no title
 * yet", so it renders as the input's placeholder rather than as text the user would
 * have to delete before typing.
 */
export function toTitleInputValue(stored: string | null | undefined): string {
  if (!stored || stored === DEFAULT_NOTE_TITLE) return "";
  return stored;
}

/**
 * What to store for a title typed into the input. An emptied field goes back to the
 * default instead of a blank title, which platforms without a display fallback would
 * render as nothing at all.
 */
export function toStoredTitle(input: string): string {
  return input === "" ? DEFAULT_NOTE_TITLE : input;
}

/** The title to show in a list for a stored title. A blank or default one is translated. */
export function displayNoteTitle(
  title: string | null | undefined,
  i18n: Translator = englishTranslator,
): string {
  return !title || UNTITLED_STORED_TITLES.includes(title) ? i18n.t("notes.untitled") : title;
}

/**
 * Whether a search has to add the untitled notes (`UNTITLED_STORED_TITLES`), because the query is
 * part of the title they are shown with. Search matches stored titles, which finds `Untitled` by
 * itself, so this is false in a language that shows the title as it is stored.
 *
 * Compared here and not in the database: SQLite's `LIKE` ignores case only for ASCII, not for `Ł`.
 */
export function queryMatchesUntitled(query: string, i18n: Translator): boolean {
  const shown = i18n.t("notes.untitled");
  const wanted = query.trim().toLowerCase();
  return shown !== DEFAULT_NOTE_TITLE && wanted !== "" && shown.toLowerCase().includes(wanted);
}
