import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import { View, TextInput, Text, Pressable, StyleSheet, Platform } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "@react-navigation/elements";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useEditorBridge, useBridgeState, TenTapStartKit, CoreBridge } from "@10play/tentap-editor";

import { userMessageText } from "@/lib/user-message";
import { useTranslation } from "@/hooks/use-translation";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNote } from "@/hooks/use-note";
import { useKeyboardVisible } from "@/hooks/use-keyboard-visible";
import { useKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { OffsetAwareKeyboardAvoidingView } from "@/components/layout/offset-aware-keyboard-avoiding-view";
import { useOfflineBannerHeight } from "@/hooks/use-offline-banner-height";
import { NoteEditor } from "@/components/editor/note-editor";
import { ImageRenderStatus } from "@/components/editor/image-render-status";
import { useImageRenderStatus } from "@/hooks/use-image-render-status";
import { useNoteAttachmentSizes } from "@/hooks/use-note-attachment-sizes";
import { editorWebViewBaseUrl } from "@/lib/editor-webview";
import { localAttachmentSrcFor, resolveAttachmentSrc } from "@/lib/data/attachment-resolver";
import { AttachmentPicker } from "@/components/editor/attachment-picker";
import { EditorSkeleton } from "@/components/ui/skeleton";
import { useAutoSave } from "@/hooks/use-auto-save";
import { buildEditorColorCss, buildEditorCss } from "@/lib/editor-css";
import { buildEditorTheme } from "@/lib/editor-theme";
import {
  ATTACHMENT_SIZES_CSS_TAG,
  PLACEHOLDER_CSS_TAG,
  buildAttachmentSizeCss,
  buildPlaceholderCss,
  toStoredTitle,
  toTitleInputValue,
  contentToTiptap,
  contentToBlocknote,
  migrateSignedUrlsToAttachmentUrls,
  resolveTipTapImageUrls,
  hasTipTapAttachmentRefs,
  toAttachmentUrl,
  isNoOpContentSave,
  rememberContentBaseline,
  serializeEditorContent,
  toEditorDoc,
  serializeLoadedDoc,
  withResolveTimeout,
  withTimeout,
} from "@drafto/shared";
import type { ContentBaseline, TipTapDoc, TipTapNode } from "@drafto/shared";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Note, Attachment } from "@/db";
import { contentTextFor } from "@/db/content-text";

function isImageMimeType(mimeType: string | null | undefined): boolean {
  return typeof mimeType === "string" && mimeType.startsWith("image/");
}

const EMPTY_DOC: TipTapDoc = { type: "doc", content: [] };

function parseInitialContent(note: Note): TipTapDoc {
  if (note.content) {
    try {
      return contentToTiptap(JSON.parse(note.content));
    } catch {
      return EMPTY_DOC;
    }
  }
  return EMPTY_DOC;
}

// Bound on resolving each attachment reference in a note, so a connected
// network with no internet can't hold the editor on its skeleton. A reference
// that times out keeps its attachment:// src and shows as unavailable, while
// the others (cached images above all) keep what they resolved to; the stored
// content is unchanged. Same bound as desktop's RESOLVE_TIMEOUT_MS.
const RESOLVE_TIMEOUT_MS = 8000;

// Bound on resolving the signed URL of a file just attached, before it is
// inserted. The user is waiting on the insert, so this is far shorter than the
// note-load bound: on a stalled network the file goes in with its
// attachment:// href after this long (a plain link until the note is opened
// again) instead of nothing appearing for 8 s. A file was just uploaded, so the
// network normally answers well inside it. Same bound as desktop's.
const INSERT_RESOLVE_TIMEOUT_MS = 1500;

// Bound on reading the editor back once it is ready to add that serialisation
// to the no-op-save baseline. Content saves wait for the read, so a stuck
// WebView reply must not hold them up for long.
const BASELINE_READ_TIMEOUT_MS = 3000;

/**
 * The no-op-save baseline for a note as it was loaded (issue #654, shared with
 * desktop): its stored content, plus the converter's serialisation of the doc
 * the editor is handed. The editor's own read-back joins it once it is ready.
 */
function createLoadBaseline(note: Note): ContentBaseline {
  const stored = note.content;
  try {
    return { stored, serializations: [serializeLoadedDoc(parseInitialContent(note))] };
  } catch (err) {
    console.warn("[editor] baseline serialisation failed", err);
    return { stored, serializations: [] };
  }
}

/**
 * A document's text with no separators. ProseMirror's load normalisation
 * (merging text runs, re-sorting marks, filling an empty doc) keeps it; typing
 * changes it.
 */
function docText(node: { text?: string; content?: TipTapNode[] }): string {
  return (node.text ?? "") + (node.content ?? []).map(docText).join("");
}

export default function EditorScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { note, loading, error } = useNote(id);
  const { sync } = useDatabase();
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  if (loading) {
    return <EditorSkeleton />;
  }

  if (error || !note) {
    return (
      <View style={styles.centered}>
        <Text style={styles.errorText}>
          {userMessageText({ key: "errors.noteNotFound", detail: error ?? undefined }, i18n)}
        </Text>
        <Pressable style={styles.retryButton} onPress={() => sync()}>
          <Text style={styles.retryText}>{i18n.t("notes.retry")}</Text>
        </Pressable>
      </View>
    );
  }

  // Render the editor only once the note is loaded so we can pass
  // initialContent to useEditorBridge — this avoids the race condition
  // where setContent is called before the TenTap WebView finishes initializing.
  return <NoteEditorView key={id} noteId={id} initialNote={note} />;
}

interface NoteEditorViewProps {
  noteId: string;
  initialNote: Note;
}

function useResolvedContent(note: Note): { content: TipTapDoc; resolving: boolean } {
  const parsed = useMemo(() => parseInitialContent(note), [note]);
  // Images and file links both resolve; a note with only files used to skip
  // it, leaving its links unopenable and without the file card (S-04).
  const needsResolving = useMemo(() => hasTipTapAttachmentRefs(parsed), [parsed]);

  const [content, setContent] = useState<TipTapDoc>(parsed);
  const [resolving, setResolving] = useState(needsResolving);

  useEffect(() => {
    if (!needsResolving) return;
    let cancelled = false;
    // Cached images resolve to their local file, with no network (ADR-0086).
    resolveTipTapImageUrls(parsed, withResolveTimeout(resolveAttachmentSrc, RESOLVE_TIMEOUT_MS))
      .then((resolved) => {
        if (!cancelled) {
          setContent(resolved);
          setResolving(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setContent(parsed);
          setResolving(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [parsed, needsResolving]);

  return { content, resolving };
}

function NoteEditorView({ noteId, initialNote }: NoteEditorViewProps) {
  const { database, sync } = useDatabase();
  const { semantic, isDark } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const headerHeight = useHeaderHeight();
  // While offline the banner sits between the header and this view (Android's offset).
  const offlineBannerHeight = useOfflineBannerHeight();
  const keyboardOffset = useKeyboardVerticalOffset(headerHeight + offlineBannerHeight);
  const insets = useSafeAreaInsets();
  const isKeyboardUp = useKeyboardVisible();
  // On a wide window the title sits in the same centred column as the body
  // (EDITOR_COLUMN_CSS). Style only: a fold or an unfold never remounts the
  // title field or the editor WebView (ADR-0119).
  const { columnStyle, sideInsetStyle } = useReadableLayout();
  const [title, setTitle] = useState(() => toTitleInputValue(initialNote.title));
  const noteIdRef = useRef(noteId);
  // Gate autosave on TenTap's readiness. Without this, onChange emissions during
  // WebView bootstrap (before initialContent has actually hydrated the editor)
  // can trigger a save that reads an empty/partial editor state and clobbers
  // the note — the same class of race that corrupted prod data on 2026-04-24.
  const editorReadyRef = useRef(false);
  const { content: resolvedContent, resolving } = useResolvedContent(initialNote);
  // Serialisations of the content this note was loaded with that a save may
  // write back without changing anything. TenTap answers the load with a
  // content-update of its own, and writing that echo bumped updated_at, showed
  // "Saved" on a note nobody had typed in, and pushed a phantom modification
  // to every device. Created once per mount (the view is keyed by note id).
  const [contentBaselines] = useState(
    () => new Map<string, ContentBaseline>([[noteId, createLoadBaseline(initialNote)]]),
  );
  const [loadedText] = useState(() => docText(parseInitialContent(initialNote)));
  // Settles once the editor's read-back has joined the baseline (or timed out);
  // content saves wait for it so the load echo is compared against it.
  const baselineSeedRef = useRef<Promise<void>>(Promise.resolve());

  // Both save handlers resolve false when they wrote nothing, which keeps the
  // status at "idle" and skips the sync (WatermelonDB bumps updated_at on every
  // update, so an unchanged write is not harmless). Each compares inside the
  // writer, so it sees whatever earlier writes produced.
  const titleSave = useAutoSave<string>({
    onSave: useCallback(
      async (text: string): Promise<boolean> => {
        if (!noteId) return false;
        const stored = toStoredTitle(text.trim());
        const written = await database.write(async () => {
          const record = await database.get<Note>("notes").find(noteId);
          if (record.title === stored) return false;
          await record.update((r) => {
            r.title = stored;
          });
          return true;
        });
        if (written) sync();
        return written;
      },
      [noteId, database, sync],
    ),
  });

  const contentSave = useAutoSave<void>({
    onSave: useCallback(async (): Promise<boolean> => {
      if (!noteId || noteIdRef.current !== noteId) return false;
      await baselineSeedRef.current;
      const json = await editor.getJSON();
      const payload = { noteId, content: serializeEditorContent(json as TipTapDoc) };
      const written = await database.write(async () => {
        const record = await database.get<Note>("notes").find(noteId);
        // Once anything really changes the row, the load baseline stops
        // applying (it is tied to the stored content it was taken against).
        if (isNoOpContentSave(contentBaselines, payload, record.content)) return false;
        await record.update((r) => {
          r.content = payload.content;
          r.contentText = contentTextFor(payload.content);
        });
        return true;
      });
      if (written) sync();
      return written;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [noteId, database, sync, contentBaselines]),
  });

  // Font and colours are set through CoreBridge so they ship with the editor's
  // initial load and are re-applied whenever the WebView reloads. A post-load
  // injectCSS alone is lost on reload, leaving dark text on the dark background.
  const bridgeExtensions = useMemo(
    () => [...TenTapStartKit, CoreBridge.configureCSS(buildEditorCss(semantic, isDark))],
    [semantic, isDark],
  );

  // Memoised: TenTap re-merges its theme whenever this object changes.
  const editorTheme = useMemo(
    () => buildEditorTheme(semantic, isDark, i18n),
    [semantic, isDark, i18n],
  );

  // Pass initialContent so TipTap has the content when it first initializes
  // inside the WebView — no race condition with setContent.
  const editor = useEditorBridge({
    bridgeExtensions,
    autofocus: false,
    // The KeyboardAvoidingView below already lifts the editor above the
    // keyboard. TenTap's own avoidance would also pad the document by the
    // keyboard height, leaving a blank band above the toolbar.
    avoidIosKeyboard: false,
    // A new note's empty doc goes in as one empty paragraph: with no block at
    // all the editor had nowhere to put the caret, so every toolbar button
    // read as disabled and the body could not be focused on iOS.
    initialContent: toEditorDoc(resolvedContent),
    // A file:// base URL lets the editor show cached attachment images
    // (ADR-0086); see NoteEditor for the WebView's file access.
    webviewBaseURL: editorWebViewBaseUrl(),
    theme: editorTheme,
    onChange: () => {
      if (!editorReadyRef.current) return;
      contentSave.trigger();
    },
  });

  const { isReady } = useBridgeState(editor);
  const imageStatus = useImageRenderStatus(editor, isReady);
  // useEditorBridge returns a new object every render; effects read the live
  // one through this ref instead of depending on it.
  const editorRef = useRef(editor);
  editorRef.current = editor;

  useEffect(() => {
    if (isReady) {
      // Read the loaded document back and add its serialisation to the
      // baseline: ProseMirror normalises what it loads (an empty doc gains a
      // paragraph, adjacent text runs merge), and the load's content-update
      // echo serialises to that. The reply must not hold a user edit, or the
      // baseline would make that edit look like a no-op and drop it. So the
      // read-back is refused if the editor was focused at any point before the
      // reply (typing needs focus, and bridge state updates reach us in order,
      // ahead of the reply), or if its text differs from the loaded doc's.
      const liveEditor = editorRef.current;
      let focused = liveEditor.getEditorState().isFocused;
      const unsubscribe = liveEditor._subscribeToEditorStateUpdate((state) => {
        if (state.isFocused) focused = true;
      });
      baselineSeedRef.current = withTimeout<object | null>(
        liveEditor.getJSON(),
        BASELINE_READ_TIMEOUT_MS,
        null,
      ).then((json) => {
        // Never rejects: content saves await this promise.
        try {
          unsubscribe();
          const baseline = contentBaselines.get(noteId);
          if (!json || !baseline || focused) return;
          const readBack = json as TipTapDoc;
          if (docText(readBack) !== loadedText) return;
          rememberContentBaseline(contentBaselines, noteId, {
            stored: baseline.stored,
            serializations: [...baseline.serializations, serializeEditorContent(readBack)],
          });
        } catch (err) {
          console.warn("[editor] baseline read-back failed", err);
        }
      });
    }
    editorReadyRef.current = isReady;
  }, [isReady, contentBaselines, loadedText, noteId]);

  // Applies a theme switch made while the note is open; the initial colours
  // already come from the bridge CSS above.
  useEffect(() => {
    if (!isReady) return;
    editor.injectCSS(buildEditorColorCss(semantic, isDark), "dark-mode");
  }, [isDark, semantic, editor, isReady]);

  // The size label on each file card (PrimeTestLab 11035 S-04), rebuilt as the
  // note's attachments change. TenTap keeps an injected stylesheet and puts it
  // back after a WebView reload, and queues it until the page can take it.
  const attachmentSizes = useNoteAttachmentSizes(noteId);
  const attachmentSizeCss = useMemo(
    () => buildAttachmentSizeCss(attachmentSizes, i18n.locale),
    [attachmentSizes, i18n.locale],
  );
  useEffect(() => {
    editorRef.current.injectCSS(attachmentSizeCss, ATTACHMENT_SIZES_CSS_TAG);
  }, [attachmentSizeCss]);

  const editorPlaceholder = i18n.t("native.editor.placeholder");
  useEffect(() => {
    editorRef.current.injectCSS(buildPlaceholderCss(editorPlaceholder), PLACEHOLDER_CSS_TAG);
  }, [editorPlaceholder]);

  const { flush: flushContent } = contentSave;

  useEffect(() => {
    flushContent();
    noteIdRef.current = noteId;
  }, [noteId, flushContent]);

  const handleTitleChange = (text: string) => {
    setTitle(text);
    titleSave.trigger(text);
  };

  const handleAttachmentReady = useCallback(
    async (attachment: Attachment) => {
      try {
        let node: TipTapNode;
        if (isImageMimeType(attachment.mimeType)) {
          // Show the picked file itself (kept in the attachment cache), so the
          // image appears at once, online or offline, with no signed URL. The
          // write below stores attachment:// (ADR-0086).
          const src = localAttachmentSrcFor(attachment);
          node = { type: "image", attrs: { src, alt: attachment.fileName } };
        } else {
          // An uploaded file is shown with its signed URL, as it is once the
          // note is opened again, so it is a file card at once (PrimeTestLab
          // 11035 S-04). Every save maps the link back to attachment://. A
          // slow resolve gives up after INSERT_RESOLVE_TIMEOUT_MS.
          const href =
            attachment.uploadStatus === "uploaded"
              ? await withResolveTimeout(resolveAttachmentSrc, INSERT_RESOLVE_TIMEOUT_MS)(
                  attachment.filePath,
                  "link",
                )
              : toAttachmentUrl(attachment.filePath);
          node = {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: attachment.fileName,
                marks: [{ type: "link", attrs: { href } }],
              },
            ],
          };
        }
        const currentJson = (await editor.getJSON()) as TipTapDoc;
        const appended: TipTapDoc = {
          type: "doc",
          content: [...(currentJson.content ?? []), node],
        };
        editor.setContent(appended);
        imageStatus.refresh();
        const blocks = contentToBlocknote(appended);
        const migrated = migrateSignedUrlsToAttachmentUrls(blocks);
        const serialized = JSON.stringify(migrated);
        await database.write(async () => {
          const record = await database.get<Note>("notes").find(noteId);
          await record.update((r) => {
            r.content = serialized;
            r.contentText = contentTextFor(serialized);
          });
        });
        sync();
      } catch (err) {
        console.warn("Failed to insert attachment inline:", err);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [noteId, database, sync],
  );

  const saveStatus =
    titleSave.status === "saving" || contentSave.status === "saving"
      ? "saving"
      : titleSave.status === "error" || contentSave.status === "error"
        ? "error"
        : titleSave.status === "saved" || contentSave.status === "saved"
          ? "saved"
          : "idle";

  if (resolving) {
    return <EditorSkeleton />;
  }

  // No header title here: the title field below is the note's title, and the
  // header (title "", back label "Notes") is set once in app/_layout.tsx.
  return (
    <View testID="editor-window" style={styles.container} onLayout={keyboardOffset.onLayout}>
      <OffsetAwareKeyboardAvoidingView
        testID="editor-keyboard-avoiding-view"
        style={styles.fill}
        // Android runs edge-to-edge, so the window no longer shrinks for the
        // keyboard and the view has to make room itself, as the auth screens do.
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        // The view starts below the header, but the keyboard's position is
        // reported in window coordinates. Without the view's distance from the
        // top of the window as the offset, the view stops that far short of the
        // keyboard and the toolbar ends up behind it. On a pushed screen that is
        // the header height; a note opened from Search is an iOS sheet, which
        // starts lower; useKeyboardVerticalOffset works the distance out.
        keyboardVerticalOffset={keyboardOffset.offset}
      >
        <View style={styles.titleRow}>
          <View testID="editor-title-column" style={[styles.titleColumn, columnStyle]}>
            <TextInput
              style={styles.titleInput}
              value={title}
              onChangeText={handleTitleChange}
              placeholder={t("notes.untitled")}
              placeholderTextColor={semantic.fgSubtle}
              returnKeyType="next"
            />
            {saveStatus === "saving" && (
              <Text style={styles.statusText}>{t("native.notes.saving")}</Text>
            )}
            {saveStatus === "saved" && (
              <Text style={styles.statusTextSaved}>{t("editor.statusSaved")}</Text>
            )}
            {saveStatus === "error" && (
              <Text style={styles.statusTextError}>{t("native.notes.saveFailed")}</Text>
            )}
          </View>
        </View>
        <View style={[styles.editorContainer, sideInsetStyle]}>
          <NoteEditor
            editor={editor}
            onMessage={imageStatus.handleMessage}
            accessory={
              <AttachmentPicker noteId={noteId} onAttachmentReady={handleAttachmentReady} />
            }
          />
          <ImageRenderStatus images={imageStatus.images} />
        </View>
        {/* Keeps the formatting toolbar (always shown, PrimeTestLab 11035 S-02)
          clear of the home indicator / gesture bar. With the keyboard up the
          keyboard covers that area, so the toolbar sits directly on it instead. */}
        <View
          testID="editor-bottom-inset"
          style={[styles.bottomInset, { height: isKeyboardUp ? 0 : insets.bottom }]}
        />
      </OffsetAwareKeyboardAvoidingView>
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: semantic.bgSubtle,
    },
    fill: {
      flex: 1,
    },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing["2xl"],
      backgroundColor: semantic.bgSubtle,
    },
    titleRow: {
      backgroundColor: semantic.bg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: semantic.border,
    },
    titleColumn: {
      flexDirection: "row",
      alignItems: "center",
    },
    titleInput: {
      flex: 1,
      fontSize: fontSizes["3xl"],
      fontWeight: "700",
      color: semantic.fg,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    statusText: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      paddingRight: spacing.lg,
    },
    statusTextSaved: {
      fontSize: fontSizes.sm,
      color: semantic.successText,
      paddingRight: spacing.lg,
    },
    statusTextError: {
      fontSize: fontSizes.sm,
      color: semantic.errorText,
      paddingRight: spacing.lg,
    },
    editorContainer: {
      flex: 1,
      // The editor's own background, so the side-inset padding (the iPhone
      // Duo's status-pill strip) reads as part of the page.
      backgroundColor: semantic.bg,
    },
    bottomInset: {
      backgroundColor: semantic.bg,
    },
    errorText: {
      fontSize: fontSizes.xl,
      color: semantic.errorText,
      textAlign: "center",
      marginBottom: spacing.lg,
    },
    retryButton: {
      backgroundColor: colors.primary[600],
      borderRadius: radii.md,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.xl,
    },
    retryText: {
      color: semantic.onPrimary,
      fontSize: fontSizes.xl,
      fontWeight: "600",
    },
  });
