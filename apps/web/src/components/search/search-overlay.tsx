"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/hooks/use-translation";
import { cn } from "@/lib/cn";
import { handleAuthError } from "@/lib/handle-auth-error";
import { displayNoteTitle } from "@/lib/note-title";
import { reportError } from "@/lib/report-error";
import { MAX_SEARCH_QUERY_LENGTH } from "@/lib/search-query";

interface SearchResult {
  id: string;
  title: string;
  notebook_id: string;
  is_trashed: boolean;
  trashed_at: string | null;
  updated_at: string;
  content_snippet: string;
}

interface SearchOverlayProps {
  open: boolean;
  onClose: () => void;
  onSelectNote: (noteId: string, notebookId: string, isTrashed: boolean) => void;
  notebooks: Array<{ id: string; name: string }>;
}

function CloseIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
    </svg>
  );
}

export function SearchOverlay({ open, onClose, onSelectNote, notebooks }: SearchOverlayProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  // Set when the last search failed (a non-OK response or a network error), so the overlay says so
  // instead of claiming there are no matching notes. A new query clears it.
  const [searchError, setSearchError] = useState(false);
  // Bumped by Retry, so the search runs again for an unchanged query.
  const [retryCount, setRetryCount] = useState(0);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const notebookMap = new Map(notebooks.map((n) => [n.id, n.name]));

  useEffect(() => {
    if (open && inputRef.current) {
      inputRef.current.focus();
    }
  }, [open]);

  // Sets the state a new search starts from. Called from the event that starts the search (a
  // keystroke or Retry), never from the effect below: React runs a keystroke's effects straight
  // after its commit, so a setState there leaves a lower-priority update pending. More than 50
  // commits in a row like that, as fast typing makes, and React throws "Maximum update depth
  // exceeded" and drops the keystroke.
  const startSearch = useCallback((nextQuery: string) => {
    const hasQuery = nextQuery.trim() !== "";
    setLoading(hasQuery);
    setSearchError(false);
    if (!hasQuery) setResults([]);
  }, []);

  const handleQueryChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setQuery(e.target.value);
      startSearch(e.target.value);
    },
    [startSearch],
  );

  // Runs the debounced request for the current query. Only the request's own callbacks set state.
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/notes/search?q=${encodeURIComponent(trimmed)}`, {
          signal: controller.signal,
        });
        if (handleAuthError(res)) return;
        if (!res.ok) {
          // Never the query text: it is the user's own words.
          reportError(new Error(`Search failed: ${res.status}`), "search-overlay", {
            extra: { status: res.status },
          });
          setResults([]);
          setSearchError(true);
          return;
        }
        const data: SearchResult[] = await res.json();
        setResults(data);
        setHighlightedIndex(0);
      } catch (err) {
        // An abort is the normal end of a search the user typed past, not a failure.
        if (err instanceof DOMException && err.name === "AbortError") return;
        reportError(err, "search-overlay");
        setResults([]);
        setSearchError(true);
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, retryCount]);

  const retrySearch = useCallback(() => {
    startSearch(query);
    setRetryCount((count) => count + 1);
    inputRef.current?.focus();
  }, [query, startSearch]);

  const selectResult = useCallback(
    (result: SearchResult) => {
      onSelectNote(result.id, result.notebook_id, result.is_trashed);
    },
    [onSelectNote],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev < results.length - 1 ? prev + 1 : prev));
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev > 0 ? prev - 1 : prev));
        return;
      }

      // Only from the search box: Enter on the Retry or Close search button does what that
      // button does.
      if (e.key === "Enter" && searchError && query.trim() && e.target === inputRef.current) {
        e.preventDefault();
        retrySearch();
        return;
      }

      if (e.key === "Enter" && results.length > 0) {
        e.preventDefault();
        selectResult(results[highlightedIndex]);
      }
    },
    [results, highlightedIndex, onClose, selectResult, searchError, query, retrySearch],
  );

  if (!open) return null;

  const trimmed = query.trim();

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]"
      onKeyDown={handleKeyDown}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Card */}
      <div className="bg-glass-bg relative z-10 flex w-full max-w-lg flex-col rounded-xl shadow-lg backdrop-blur-[16px]">
        {/* Header */}
        <div className="flex items-center gap-2 p-3">
          <Input
            ref={inputRef}
            value={query}
            onChange={handleQueryChange}
            // The route rejects a longer query, which would only ever show as a failed search.
            maxLength={MAX_SEARCH_QUERY_LENGTH}
            placeholder={t("search.placeholder")}
            className="flex-1"
          />
          <IconButton size="sm" onClick={onClose} aria-label={t("search.close")}>
            <CloseIcon />
          </IconButton>
        </div>

        {/* Results */}
        <div className="max-h-80 overflow-y-auto p-2" data-testid="search-results">
          {loading && (
            <p className="text-fg-muted px-3 py-4 text-center text-sm">{t("search.searching")}</p>
          )}

          {!loading && trimmed && searchError && (
            <Alert className="m-1" action={{ label: t("notes.retry"), onClick: retrySearch }}>
              {t("search.failed")}
            </Alert>
          )}

          {!loading && trimmed && !searchError && results.length === 0 && (
            <p className="text-fg-muted px-3 py-4 text-center text-sm">{t("search.noResults")}</p>
          )}

          {!loading &&
            results.map((result, index) => (
              <button
                key={result.id}
                type="button"
                className={cn(
                  "flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-left",
                  index === highlightedIndex ? "bg-bg-muted" : "hover:bg-bg-muted",
                )}
                onClick={() => selectResult(result)}
                onMouseEnter={() => setHighlightedIndex(index)}
              >
                <div className="flex items-center gap-2">
                  <span className="text-fg truncate font-medium">
                    {displayNoteTitle(result.title, i18n)}
                  </span>
                  <Badge>{notebookMap.get(result.notebook_id) ?? t("notebooks.unknown")}</Badge>
                  {result.is_trashed && <Badge variant="warning">{t("trash.title")}</Badge>}
                </div>
                {result.content_snippet && (
                  <p className="text-fg-muted truncate text-sm">{result.content_snippet}</p>
                )}
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}
