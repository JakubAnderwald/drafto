"use client";

import { use, useState, useCallback, useRef } from "react";
import { handleAuthError } from "@/lib/handle-auth-error";
import { displayNoteTitle } from "@/lib/note-title";
import { IconButton } from "@/components/ui/icon-button";
import { DropdownMenu, DropdownMenuItem, DropdownMenuLabel } from "@/components/ui/dropdown-menu";
import { RelativeTime } from "@/components/notes/relative-time";
import { useTranslation } from "@/hooks/use-translation";
import type { NoteListPatch } from "@/lib/note-patch";

interface NoteListItem {
  id: string;
  title: string;
  updated_at: string;
}

interface NotebookOption {
  id: string;
  name: string;
}

interface NoteListProps {
  notebookId: string;
  selectedNoteId: string | null;
  onSelectNote: (id: string | null) => void;
  onCreateNote: () => void;
  /**
   * `remainingIds` lists, in order, the notes left after the moved note's row was
   * removed. The parent picks the next selection from them once the move succeeds,
   * if the moved note is still the selected one. The list leaves the selection alone
   * on a move or delete: changing it refetches the list while the request is still
   * in flight.
   */
  onMoveNote?: (noteId: string, targetNotebookId: string, remainingIds: string[]) => void;
  /** `remainingIds` works as in `onMoveNote`. */
  onDeleteNote?: (noteId: string, remainingIds: string[]) => void;
  notebooks?: NotebookOption[];
  refreshTrigger?: number;
  lastNoteUpdate?: NoteListPatch | null;
  initialNotes?: NoteListItem[];
}

// Browser-only. On the server these Maps would live for the whole process and be
// shared by every user's request, so a server render never reads or writes them.
const notesCache = new Map<string, Promise<NoteListItem[]>>();
// A failed fetch leaves `notesCache` at once, so no later render is handed its
// rejection: a retry fetches again. It waits here for the render React schedules when
// the promise rejects, which must read the same promise for `use()` to throw the error
// into the error boundary. If that render missed and fetched again instead, a lasting
// failure would refetch for ever behind the loading skeleton and never show the error.
const failedNotes = new Map<string, Promise<NoteListItem[]>>();
// How long a failure nobody read stays parked, for example when the list unmounted
// while its fetch was in flight. React's render follows the rejection far sooner. A
// failure must not outlive this: AppShell's trigger restarts at 0 when it mounts
// again, so a later visit can ask for the same key.
const UNREAD_FAILURE_TTL_MS = 10_000;

/** Drops `cacheKey`'s parked failure after `delayMs`, unless a newer one replaced it. */
function expireFailure(cacheKey: string, failed: Promise<NoteListItem[]>, delayMs: number) {
  setTimeout(() => {
    if (failedNotes.get(cacheKey) === failed) failedNotes.delete(cacheKey);
  }, delayMs);
}

/** Drops every entry for `notebookId`, so a notebook keeps at most one cached list. */
function evictNotebook(notebookId: string) {
  // Notebook IDs are fixed-length UUIDs, so the prefix never matches another
  // notebook's keys.
  const prefix = `${notebookId}-`;
  for (const cache of [notesCache, failedNotes]) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

function fetchNotes(notebookId: string, cacheKey: string): Promise<NoteListItem[]> {
  // A server render has no origin to resolve the relative URL against, and the
  // layout already prefetches the notes it shows (`initialNotes`). Failing here,
  // before the cache is touched, lets the Suspense boundary fall back to a client
  // render instead of caching a rejected promise for every later request.
  if (typeof window === "undefined") {
    throw new Error(
      "NoteList fetched notes during a server render. Pass the server-fetched notes as initialNotes.",
    );
  }

  const cached = notesCache.get(cacheKey);
  if (cached) return cached;

  const failed = failedNotes.get(cacheKey);
  if (failed) {
    // Every read in this render gets the rejection, including the synchronous retry
    // React makes after an error and StrictMode's second call. Once the task is
    // over the error has reached the boundary, and the next render fetches again.
    expireFailure(cacheKey, failed, 0);
    return failed;
  }

  // A new key means a newer refresh of this notebook, so its older lists are stale.
  // Without this, every refresh (each note click bumps the trigger) would add an
  // entry for the tab's lifetime.
  evictNotebook(notebookId);

  const promise: Promise<NoteListItem[]> = fetch(`/api/notebooks/${notebookId}/notes`)
    .then((res) => {
      if (handleAuthError(res)) return [] as NoteListItem[];
      if (!res.ok) throw new Error(`Failed to fetch notes: ${res.status}`);
      return res.json();
    })
    .then((data: NoteListItem[]) => data)
    .catch((error: unknown) => {
      // Only while the key still holds this request: a newer one may have replaced it.
      if (notesCache.get(cacheKey) === promise) {
        notesCache.delete(cacheKey);
        failedNotes.set(cacheKey, promise);
        expireFailure(cacheKey, promise, UNREAD_FAILURE_TTL_MS);
      }
      throw error;
    });

  notesCache.set(cacheKey, promise);
  return promise;
}

export function NoteList({
  notebookId,
  selectedNoteId,
  onSelectNote,
  onCreateNote,
  onMoveNote,
  onDeleteNote,
  notebooks = [],
  refreshTrigger = 0,
  lastNoteUpdate,
  initialNotes: serverNotes,
}: NoteListProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const cacheKey = `${notebookId}-${refreshTrigger}`;

  // Before the first refresh, the layout's prefetched notes are used as they are, on
  // the server and in the browser alike: nothing is fetched or cached, and hydration
  // sees the list the server sent. Every refresh fetches fresh data. `use()` may be
  // called conditionally, unlike the other hooks.
  const initialNotes =
    serverNotes && refreshTrigger === 0 ? serverNotes : use(fetchNotes(notebookId, cacheKey));
  const [notes, setNotes] = useState(initialNotes);
  const [prevInitialNotes, setPrevInitialNotes] = useState(initialNotes);
  const [prevNoteUpdate, setPrevNoteUpdate] = useState(lastNoteUpdate);
  const [menuOpenForNote, setMenuOpenForNote] = useState<string | null>(null);
  // The open row menu's trigger, so clicking it closes the menu instead of closing and
  // reopening it. Only the row whose menu is open gets the ref: this relies on at most one
  // row menu being open at a time.
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  // Update notes when cache key changes (new data loaded via refreshTrigger)
  // Track prevInitialNotes separately so optimistic updates aren't reverted
  if (prevInitialNotes !== initialNotes) {
    setPrevInitialNotes(initialNotes);
    setNotes(initialNotes);
  }

  // Patch a single row in-place after a local save or an externally-observed change
  // (no re-fetch — a refetch here would re-suspend the open editor too).
  if (lastNoteUpdate && lastNoteUpdate !== prevNoteUpdate) {
    setPrevNoteUpdate(lastNoteUpdate);
    // Hoisted to a const because TypeScript drops the narrowing on a destructured
    // parameter once it is referenced inside a closure.
    const patch = lastNoteUpdate;
    setNotes((prev) =>
      "removed" in patch
        ? prev.filter((n) => n.id !== patch.noteId)
        : prev.map((n) =>
            n.id === patch.noteId ? { ...n, updated_at: patch.updatedAt, title: patch.title } : n,
          ),
    );
  }

  // Delete and move remove the row at once and leave the selection to the parent,
  // which changes it after the request settles (#461). Selecting the next note now
  // would refetch the list while the request is in flight, and that response could
  // still contain the removed note. The remaining notes are worked out here, outside
  // any state updater, so React StrictMode's double-invoked updaters stay pure.
  const handleDelete = useCallback(
    (noteId: string) => {
      const remaining = notes.filter((n) => n.id !== noteId);
      setNotes(remaining);
      setMenuOpenForNote(null);
      onDeleteNote?.(
        noteId,
        remaining.map((n) => n.id),
      );
    },
    [notes, onDeleteNote],
  );

  const handleMove = useCallback(
    (noteId: string, targetNotebookId: string) => {
      if (!onMoveNote) return;
      const remaining = notes.filter((n) => n.id !== noteId);
      setNotes(remaining);
      setMenuOpenForNote(null);
      onMoveNote(
        noteId,
        targetNotebookId,
        remaining.map((n) => n.id),
      );
    },
    [notes, onMoveNote],
  );

  const otherNotebooks = notebooks.filter((nb) => nb.id !== notebookId);
  const hasActions = Boolean(onDeleteNote || (onMoveNote && otherNotebooks.length > 0));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between p-3">
        <h2 className="text-fg-muted text-xs font-semibold tracking-wide uppercase">
          {t("notes.title")}
        </h2>
        <IconButton size="sm" variant="ghost" onClick={onCreateNote} aria-label={t("notes.new")}>
          <svg
            aria-hidden="true"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
        </IconButton>
      </div>

      {notes.length === 0 ? (
        <div className="flex flex-col items-center gap-2 p-6 text-center">
          <svg
            aria-hidden="true"
            className="text-fg-subtle h-8 w-8"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V9a2 2 0 012-2h2a2 2 0 012 2v9a2 2 0 01-2 2h-2z"
            />
          </svg>
          <p className="text-fg-subtle text-sm">{t("notes.empty")}</p>
        </div>
      ) : (
        <nav className="flex-1 overflow-y-auto">
          <ul className="space-y-0.5 p-2">
            {notes.map((note) => (
              <li key={note.id} className="group relative">
                <button
                  onClick={() => onSelectNote(note.id)}
                  {...(selectedNoteId === note.id && { "data-testid": "note-item-active" })}
                  className={`w-full rounded-md py-2 text-left transition-colors duration-[var(--transition-fast)] ${
                    // Reserve the actions button's width on every pointer, not only on hover,
                    // so the title truncates before the ⋮ and never moves when it appears. A
                    // touch-only pointer reserves the ⋮'s larger 44 px tap target (#899).
                    hasActions ? "pr-10 pl-3 [@media(hover:none)]:pr-12" : "px-3"
                  } ${
                    selectedNoteId === note.id
                      ? "bg-sidebar-active text-sidebar-active-text border-primary-500 border-l-[3px] font-medium"
                      : "text-fg hover:bg-bg-muted"
                  }`}
                >
                  <p className="truncate text-sm font-medium">
                    {displayNoteTitle(note.title, i18n)}
                  </p>
                  <p className="text-fg-subtle mt-0.5 flex items-center gap-1 text-xs">
                    <svg
                      aria-hidden="true"
                      className="h-3 w-3"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                    <RelativeTime value={note.updated_at} />
                  </p>
                </button>

                {hasActions && (
                  <IconButton
                    ref={menuOpenForNote === note.id ? menuTriggerRef : undefined}
                    size="sm"
                    variant="ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpenForNote(menuOpenForNote === note.id ? null : note.id);
                    }}
                    // On a touch-only pointer the button grows to a 44 px tap target, anchored
                    // to the row's corner so the icon's centre stays where it is (#899).
                    className="absolute top-2 right-2 opacity-0 transition-opacity duration-[var(--transition-fast)] group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:top-0 [@media(hover:none)]:right-0 [@media(hover:none)]:h-11 [@media(hover:none)]:w-11 [@media(hover:none)]:opacity-100"
                    aria-label={t("notes.actionsFor", {
                      title: displayNoteTitle(note.title, i18n),
                    })}
                  >
                    <svg
                      aria-hidden="true"
                      focusable="false"
                      className="h-4 w-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M12 5v.01M12 12v.01M12 19v.01"
                      />
                    </svg>
                  </IconButton>
                )}

                <DropdownMenu
                  open={menuOpenForNote === note.id}
                  onClose={() => setMenuOpenForNote(null)}
                  triggerRef={menuTriggerRef}
                  align="right"
                  // On a touch-only pointer the menu opens below the 44 px ⋮, so a second tap
                  // on the ⋮ to close it can't land on a menu item (#899).
                  className="top-8 [@media(hover:none)]:top-11"
                >
                  {onDeleteNote && (
                    <DropdownMenuItem
                      variant="danger"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDelete(note.id);
                      }}
                    >
                      {t("notes.delete")}
                    </DropdownMenuItem>
                  )}
                  {onMoveNote && otherNotebooks.length > 0 && (
                    <>
                      <DropdownMenuLabel>{t("notes.moveTo")}</DropdownMenuLabel>
                      {otherNotebooks.map((nb) => (
                        <DropdownMenuItem
                          key={nb.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMove(note.id, nb.id);
                          }}
                        >
                          {nb.name}
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                </DropdownMenu>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
