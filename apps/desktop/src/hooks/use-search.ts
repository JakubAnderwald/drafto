import { useState, useEffect } from "react";
import { Q } from "@nozbe/watermelondb";

import { database, Note } from "@/db";

/** Quiet period after the last keystroke before a search runs (web's value). */
export const SEARCH_DEBOUNCE_MS = 300;
/** Most results a search returns (the web `search_notes` RPC's `limit 50`). */
export const SEARCH_RESULT_LIMIT = 50;

export function useSearch(query: string) {
  const [results, setResults] = useState<Note[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keyed on the trimmed text, so a trailing space doesn't restart the search.
  const trimmed = query.trim();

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
      const sanitized = Q.sanitizeLikeString(trimmed);
      // Body matches go against content_text, the note's visible text, not the
      // raw BlockNote JSON in `content` (ADR-0110).
      subscription = database
        .get<Note>("notes")
        .query(
          Q.experimentalJoinTables(["notebooks"]),
          Q.or(
            Q.where("title", Q.like(`%${sanitized}%`)),
            Q.where("content_text", Q.like(`%${sanitized}%`)),
            Q.on("notebooks", "name", Q.like(`%${sanitized}%`)),
          ),
          Q.sortBy("updated_at", Q.desc),
          Q.take(SEARCH_RESULT_LIMIT),
        )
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
  }, [trimmed]);

  return { results, loading, error };
}
