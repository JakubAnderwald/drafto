import { useState, useEffect } from "react";
import { Q } from "@nozbe/watermelondb";
import type { Clause } from "@nozbe/watermelondb/QueryDescription";
import { UNTITLED_STORED_TITLES, queryMatchesUntitled } from "@drafto/shared";

import { database, Note } from "@/db";
import { useTranslation } from "@/hooks/use-translation";

/** Quiet period after the last keystroke before a search runs (web's value). */
export const SEARCH_DEBOUNCE_MS = 300;
/** Most results a search returns (the web `search_notes` RPC's `limit 50`). */
export const SEARCH_RESULT_LIMIT = 50;

/**
 * The clauses of a search for `text` (already trimmed), on the `notes` collection. `withUntitled`
 * adds the notes without a title, which are stored as `Untitled` whatever the language shows.
 */
export function searchClauses(text: string, withUntitled: boolean): Clause[] {
  const pattern = Q.like(`%${Q.sanitizeLikeString(text)}%`);
  return [
    Q.experimentalJoinTables(["notebooks"]),
    Q.or(
      Q.where("title", pattern),
      // Body matches go against content_text, the note's visible text, not the
      // raw BlockNote JSON in `content` (ADR-0110).
      Q.where("content_text", pattern),
      Q.on("notebooks", "name", pattern),
      ...(withUntitled ? [Q.where("title", Q.oneOf([...UNTITLED_STORED_TITLES]))] : []),
    ),
    Q.sortBy("updated_at", Q.desc),
    Q.take(SEARCH_RESULT_LIMIT),
  ];
}

export function useSearch(query: string) {
  const i18n = useTranslation();
  const [results, setResults] = useState<Note[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keyed on the trimmed text, so a trailing space doesn't restart the search.
  const trimmed = query.trim();
  // Also a dependency below, so a language change re-runs an open search it affects.
  const withUntitled = queryMatchesUntitled(trimmed, i18n);

  useEffect(() => {
    if (!trimmed) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);

    let subscription: { unsubscribe: () => void } | null = null;
    const timer = setTimeout(() => {
      subscription = database
        .get<Note>("notes")
        .query(...searchClauses(trimmed, withUntitled))
        .observe()
        .subscribe({
          next: (records) => {
            setResults(records);
            setLoading(false);
          },
          error: (err) => {
            setError(err instanceof Error ? err.message : "Failed to search notes");
            setLoading(false);
          },
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      subscription?.unsubscribe();
    };
  }, [trimmed, withUntitled]);

  return { results, loading, error };
}
