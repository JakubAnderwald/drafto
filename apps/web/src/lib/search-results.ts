import { UNTITLED_STORED_TITLES, extractTextFromContent, type Json } from "@drafto/shared";

/** Most results a search returns: the `limit 50` of the `search_notes` database function. */
export const SEARCH_RESULT_LIMIT = 50;

/** The length of the snippets `search_notes` returns. */
const SNIPPET_LENGTH = 100;

/** A row of `search_notes`, and a result of `GET /api/notes/search`. */
export interface SearchNoteResult {
  id: string;
  title: string;
  notebook_id: string;
  is_trashed: boolean;
  trashed_at: string | null;
  updated_at: string;
  content_snippet: string;
}

/** The columns of a note that `untitledNoteResult` reads. */
export const UNTITLED_NOTE_COLUMNS =
  "id, title, notebook_id, is_trashed, trashed_at, updated_at, content";

type UntitledNote = Omit<SearchNoteResult, "content_snippet"> & { content: Json | null };

/** An untitled note as a search result, with the start of its text as the snippet. */
export function untitledNoteResult({ content, ...note }: UntitledNote): SearchNoteResult {
  // Split by code point, as Postgres counts, so an emoji at the cut stays whole.
  const snippet = [...extractTextFromContent(content)].slice(0, SNIPPET_LENGTH).join("");
  return { ...note, content_snippet: snippet };
}

/** Newest first. Postgres formats every `updated_at` the same way, so they compare as text. */
function byNewest(a: SearchNoteResult, b: SearchNoteResult): number {
  if (a.updated_at === b.updated_at) return 0;
  return a.updated_at < b.updated_at ? 1 : -1;
}

/**
 * Adds the untitled notes to the `search_notes` matches for a query that is part of the title
 * they are shown with (`queryMatchesUntitled`). They rank as title matches, so the order stays
 * the function's own: title, then notebook, then text matches, newest first within the titles.
 * A note in both lists is kept once, with the function's snippet, which is centred on the match.
 */
export function mergeUntitledNotes(
  matches: readonly SearchNoteResult[],
  untitled: readonly SearchNoteResult[],
  query: string,
): SearchNoteResult[] {
  const wanted = query.toLowerCase();
  const isTitleMatch = ({ title }: SearchNoteResult) =>
    UNTITLED_STORED_TITLES.includes(title) || title.toLowerCase().includes(wanted);
  const matchedIds = new Set(matches.map(({ id }) => id));

  const titleMatches = [
    ...matches.filter(isTitleMatch),
    ...untitled.filter(({ id }) => !matchedIds.has(id)),
  ].sort(byNewest);
  const otherMatches = matches.filter((match) => !isTitleMatch(match));

  return [...titleMatches, ...otherMatches].slice(0, SEARCH_RESULT_LIMIT);
}
