import { useState, useMemo, useCallback } from "react";
import { View, StyleSheet } from "react-native";
import { DEFAULT_NOTE_TITLE } from "@drafto/shared";

import { useTheme } from "@/providers/theme-provider";
import { useMenuActions } from "@/providers/menu-provider";
import { useAuth } from "@/providers/auth-provider";
import { useNotebooks } from "@/hooks/use-notebooks";
import { database, Note } from "@/db";
import { generateId } from "@/lib/generate-id";
import type { SemanticColors } from "@/theme/tokens";
import { NotebooksSidebar } from "@/components/sidebar/notebooks-sidebar";
import { NoteList } from "@/components/notes/note-list";
import { NoteEditorPanel, type FindSignal } from "@/components/notes/note-editor-panel";
import { TrashList } from "@/components/notes/trash-list";
import { SearchOverlay } from "@/components/search/search-overlay";
import { OfflineBanner } from "@/components/offline-banner";

const SIDEBAR_WIDTH = 220;
const NOTE_LIST_WIDTH = 280;

export function MainScreen() {
  const { semantic } = useTheme();
  const { user } = useAuth();
  const { notebooks } = useNotebooks();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  const [selectedNotebookId, setSelectedNotebookId] = useState<string | undefined>();
  const [selectedNoteId, setSelectedNoteId] = useState<string | undefined>();
  const [showTrash, setShowTrash] = useState(false);
  const [searchVisible, setSearchVisible] = useState(false);
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [triggerNewNotebook, setTriggerNewNotebook] = useState(false);
  // Bumped by the native Find menu items; NoteEditorPanel reacts to nonce changes.
  const [findSignal, setFindSignal] = useState<FindSignal>({ command: "open", nonce: 0 });

  // Clear note selection when switching notebooks
  const handleSelectNotebook = useCallback((id: string) => {
    setSelectedNotebookId(id);
    setSelectedNoteId(undefined);
    setShowTrash(false);
  }, []);

  const handleToggleTrash = useCallback(() => {
    setShowTrash((prev) => {
      if (!prev) {
        setSelectedNoteId(undefined);
      }
      return !prev;
    });
  }, []);

  const handleSelectNoteFromSearch = useCallback((noteId: string) => {
    setSelectedNoteId(noteId);
    setShowTrash(false);
  }, []);

  const handleOpenSearch = useCallback(() => {
    setSearchVisible(true);
  }, []);

  // A notebook deleted here or by a sync from another device can still be the selected one.
  // Treat it as unselected: a note created in it would fail the server's notebook foreign key
  // and block every later sync.
  const activeNotebookId = notebooks.some((nb) => nb.id === selectedNotebookId)
    ? selectedNotebookId
    : undefined;
  // New Note needs a notebook the user can see it go into; none is highlighted in Trash.
  const canCreateNote = activeNotebookId !== undefined && user !== null && !showTrash;

  const handleNewNote = useCallback(async () => {
    if (!activeNotebookId || !user) return;
    try {
      const noteId = generateId();
      await database.write(async () => {
        await database.get<Note>("notes").create((n) => {
          n._raw.id = noteId;
          n.remoteId = noteId;
          n.userId = user.id;
          n.notebookId = activeNotebookId;
          n.title = DEFAULT_NOTE_TITLE;
          n.content = null;
          n.contentText = null;
          n.isTrashed = false;
        });
      });
      setSelectedNoteId(noteId);
    } catch (err) {
      console.error("Failed to create note from menu:", err);
    }
  }, [activeNotebookId, user]);

  const handleNewNotebook = useCallback(() => {
    setSidebarVisible(true);
    setTriggerNewNotebook(true);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setSidebarVisible((prev) => !prev);
  }, []);

  const handleFindInNote = useCallback(() => {
    setFindSignal((prev) => ({ command: "open", nonce: prev.nonce + 1 }));
  }, []);

  const handleFindNext = useCallback(() => {
    setFindSignal((prev) => ({ command: "next", nonce: prev.nonce + 1 }));
  }, []);

  const handleFindPrevious = useCallback(() => {
    setFindSignal((prev) => ({ command: "prev", nonce: prev.nonce + 1 }));
  }, []);

  useMenuActions({
    // Disabled, not enabled and doing nothing, while there is nowhere to put a new note.
    newNote: canCreateNote ? handleNewNote : undefined,
    newNotebook: handleNewNotebook,
    openSearch: handleOpenSearch,
    toggleSidebar: handleToggleSidebar,
    showTrash: handleToggleTrash,
    findInNote: handleFindInNote,
    findNext: handleFindNext,
    findPrevious: handleFindPrevious,
  });

  return (
    <View style={styles.container}>
      {/* In the layout flow: while it shows, the three panes start below it. */}
      <OfflineBanner />

      <View style={styles.layout} testID="main-layout">
        {/* Sidebar: notebooks */}
        {sidebarVisible && (
          <View style={[styles.sidebar, { width: SIDEBAR_WIDTH }]}>
            <NotebooksSidebar
              selectedNotebookId={selectedNotebookId}
              onSelectNotebook={handleSelectNotebook}
              showTrash={showTrash}
              onToggleTrash={handleToggleTrash}
              onOpenSearch={handleOpenSearch}
              triggerCreate={triggerNewNotebook}
              onTriggerCreateHandled={() => setTriggerNewNotebook(false)}
            />
          </View>
        )}

        {/* Middle: note list or trash */}
        <View style={[styles.noteList, { width: NOTE_LIST_WIDTH }]}>
          {showTrash ? (
            <TrashList />
          ) : (
            <NoteList
              notebookId={activeNotebookId}
              selectedNoteId={selectedNoteId}
              onSelectNote={setSelectedNoteId}
            />
          )}
        </View>

        {/* Right: editor */}
        <View style={styles.editor}>
          {showTrash ? null : <NoteEditorPanel noteId={selectedNoteId} findSignal={findSignal} />}
        </View>
      </View>

      <SearchOverlay
        visible={searchVisible}
        onClose={() => setSearchVisible(false)}
        onSelectNote={handleSelectNoteFromSearch}
      />
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: semantic.bg,
    },
    layout: {
      flex: 1,
      flexDirection: "row",
    },
    sidebar: {
      flexShrink: 0,
    },
    noteList: {
      flexShrink: 0,
    },
    editor: {
      flex: 1,
    },
  });
