import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { View, Text, TextInput, StyleSheet, ActivityIndicator } from "react-native";
import { useEditorBridge } from "@10play/tentap-editor";
import type { WebViewMessageEvent } from "react-native-webview";

import { useNote } from "@/hooks/use-note";
import { useAutoSave } from "@/hooks/use-auto-save";
import { useTheme } from "@/providers/theme-provider";
import { useNoteAttachmentSizes } from "@/hooks/use-note-attachment-sizes";
import { database, Note, type Attachment } from "@/db";
import { contentTextFor } from "@/db/content-text";
import {
  ATTACHMENT_SIZES_CSS_TAG,
  buildAttachmentSizeCss,
  contentToTiptap,
  formatRelativeTime,
  toAttachmentUrl,
  isNoOpContentSave,
  queueNoteWrite,
  rememberContentBaseline,
  serializeEditorContent,
  serializeLoadedDoc,
  toEditorDoc,
  toStoredTitle,
  toTitleInputValue,
  withResolveTimeout,
  withTimeout,
} from "@drafto/shared";
import type { ContentBaseline, PlainMessageKey, TipTapDoc, TipTapNode } from "@drafto/shared";
import { localAttachmentSrcFor, resolveAttachmentSrc } from "@/lib/data";
import { editorWebViewBaseUrl } from "@/lib/editor-webview";
import { buildEditorTheme } from "@/lib/editor-theme";
import { useImageRenderStatus } from "@/hooks/use-image-render-status";
import { useTranslation } from "@/hooks/use-translation";
import { colors, fontFamily, fontSizes, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import { EmptyState } from "@/components/ui/empty-state";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { CalendarIcon } from "@/components/ui/icons/calendar-icon";
import { ClockIcon } from "@/components/ui/icons/clock-icon";
import { NoteEditor } from "@/components/editor/note-editor";
import { ImageRenderStatus } from "@/components/editor/image-render-status";
import { EDITOR_BRIDGE_EXTENSIONS } from "@/components/editor/editor-bridge-extensions";
import { FindBar } from "@/components/editor/find-bar";
import {
  findSearchJS,
  findStepJS,
  findClearJS,
  parseFindResult,
  type FindResult,
} from "@/components/editor/find-engine";
import { AttachmentPicker } from "@/components/editor/attachment-picker";
import { isCatastrophicEraseSave } from "@/components/notes/erase-tripwire";
import {
  classifyNoteContent,
  resolveImageUrlsOrFallback,
} from "@/components/notes/note-content-loader";

/** Its own tag: TenTap's placeholder stylesheet, which this adds to, is tagged "placeholder". */
const PLACEHOLDER_CSS_TAG = "placeholder-text";

type SaveStatusKey = "saving" | "saved" | "error";

const saveStatusConfig: Record<SaveStatusKey, { label: PlainMessageKey; variant: BadgeVariant }> = {
  saving: { label: "editor.statusSaving", variant: "warning" },
  saved: { label: "editor.statusSaved", variant: "success" },
  error: { label: "editor.statusError", variant: "error" },
};

// Autosave payloads carry the noteId of the note that was being edited when the
// save was queued. Looking up the record by id inside the save handler (rather
// than closing over the `note` prop) makes it impossible for a late-firing
// debounced save to land on the wrong row if the user has since switched notes.
type TitleSavePayload = { noteId: string; title: string };
type ContentSavePayload = { noteId: string; content: string };

function isImageMimeType(mimeType: string | null | undefined): boolean {
  return typeof mimeType === "string" && mimeType.startsWith("image/");
}

// Bound on resolving each attachment reference, so a never-settling
// signed-URL fetch can't hang a note load (and strand the loading overlay). A
// reference that times out keeps its attachment:// src and degrades to a
// placeholder, while the others keep what they resolved to; attachment:// is
// the canonical stored form, so persisting it back is non-destructive.
const RESOLVE_TIMEOUT_MS = 8000;

// Bound on resolving the signed URL of a file just attached, before it is
// inserted. The user is waiting on the insert, so this is far shorter than the
// note-load bound: on a stalled network the file goes in with its
// attachment:// href after this long (a plain link until the note is opened
// again) instead of nothing appearing for 8 s. A file was just uploaded, so the
// network normally answers well inside it. Same bound as mobile's.
const INSERT_RESOLVE_TIMEOUT_MS = 1500;

async function buildInsertNode(attachment: Attachment): Promise<TipTapNode> {
  if (isImageMimeType(attachment.mimeType)) {
    // tentap's image node renders `<img src>` directly, so show the picked file
    // itself, kept in the attachment cache: it appears at once, online or
    // offline, with no network call. The save pipeline rewrites the local src
    // back to attachment:// in the DB (ADR-0086). Never rejects: with no local
    // copy it falls back to attachment://, which the next load resolves.
    const src = await localAttachmentSrcFor(attachment);
    return { type: "image", attrs: { src, alt: attachment.fileName } };
  }
  // An uploaded file is shown with its signed URL, as it is once the note is
  // opened again, so it is a file card at once (PrimeTestLab 11035 S-04).
  // Every save maps the link back to attachment://. Never rejects: on a
  // failure, or after INSERT_RESOLVE_TIMEOUT_MS, it keeps attachment://.
  const href =
    attachment.uploadStatus === "uploaded"
      ? await withResolveTimeout(resolveAttachmentSrc, INSERT_RESOLVE_TIMEOUT_MS)(
          attachment.filePath,
          "link",
        )
      : toAttachmentUrl(attachment.filePath);
  return {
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

// Bound on reading the editor back after a load to add its serialisation to
// the no-op-save baseline. On timeout the autosave gate still opens without it,
// so a stuck WebView reply can never strand the loading overlay.
const BASELINE_READ_TIMEOUT_MS = 3000;

/** Imperative signal from the native Find menu items (Cmd+F / Cmd+G / Cmd+Shift+G). */
export interface FindSignal {
  command: "open" | "next" | "prev";
  /** Incremented on each menu invocation so repeats re-trigger the panel. */
  nonce: number;
}

interface NoteEditorPanelProps {
  noteId: string | undefined;
  findSignal?: FindSignal;
}

export function NoteEditorPanel({ noteId, findSignal }: NoteEditorPanelProps) {
  const { note, loading } = useNote(noteId);
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic, isDark } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // Memoised: TenTap re-merges its theme whenever this object changes.
  const editorTheme = useMemo(
    () => buildEditorTheme(semantic, isDark, i18n),
    [semantic, isDark, i18n],
  );

  const [title, setTitle] = useState("");

  // noteIdRef tracks which note the panel is currently *displaying* (updated as
  // soon as a note switch is intended). loadedNoteIdRef tracks which note's
  // content is actually inside the WebView editor right now (set only after
  // setContent has completed and the editor has been read back). Autosave is
  // gated on loadedNoteIdRef so that onChange events emitted before a load
  // finishes are ignored and cannot leak the previous note's content into the
  // newly-switched-to row.
  const noteIdRef = useRef<string | undefined>(undefined);
  const loadedNoteIdRef = useRef<string | null>(null);
  // Per-note serialisations of the content each note was loaded with, so a
  // save that would only write it back (the load's own content-update echo,
  // or an edit reverted before the debounce fired) is skipped instead of
  // bumping updated_at (issue #654). Keyed by noteId, not "the current note": a
  // flush-on-switch save for the outgoing note runs after the refs have moved on.
  const contentBaselinesRef = useRef(new Map<string, ContentBaseline>());
  // In-flight content writes per note, so each no-op check runs only after the
  // note's earlier writes have committed and it sees the row they produced.
  const contentWriteQueuesRef = useRef(new Map<string, Promise<unknown>>());
  // Tracks the last-handled findSignal so the effect fires once per menu press.
  const lastFindNonceRef = useRef(0);
  // Debounces find-as-you-type so a full ProseMirror tree-walk (the injected
  // engine re-scans every text node per search) doesn't run on every keystroke.
  const findDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The query that debounce is still holding back, or null once it has been searched.
  const pendingFindQueryRef = useRef<string | null>(null);

  // Both save handlers resolve false when they wrote nothing, so the status
  // badge stays clear instead of reporting "Saved" for a skipped save.
  const handleSaveTitle = useCallback(async (payload: TitleSavePayload): Promise<boolean> => {
    // A cleared field means "untitled", stored as the default title, as on web and mobile.
    const title = payload.title.trim() ? payload.title : toStoredTitle("");
    const record = await database.get<Note>("notes").find(payload.noteId);
    return database.write(async () => {
      // WatermelonDB bumps updated_at on every update, so an unchanged title
      // (e.g. an edit reverted before the debounce fired) must not be written
      // (issue #654). Compared inside the writer, so earlier writes have landed.
      if (record.title === title) return false;
      await record.update((n) => {
        n.title = title;
      });
      return true;
    });
  }, []);

  const handleSaveContent = useCallback(
    (payload: ContentSavePayload) =>
      queueNoteWrite(contentWriteQueuesRef.current, payload.noteId, async (): Promise<boolean> => {
        const record = await database.get<Note>("notes").find(payload.noteId);
        // WatermelonDB bumps updated_at on every update, so writing back
        // unchanged content would still re-sort the note list and sync a
        // "modification" to every device. Merely opening a note must never
        // write it.
        if (isNoOpContentSave(contentBaselinesRef.current, payload, record.content)) return false;
        if (isCatastrophicEraseSave(record.content, payload.content)) {
          console.warn(
            "[note-editor] tripwire blocked catastrophic-erase save",
            `noteId=${payload.noteId}`,
            `existing=${record.content?.length ?? 0}B`,
            `incoming=${payload.content.length}B`,
          );
          return false;
        }
        // After this write the row holds the editor's own serialisation, so a
        // repeat of this payload matches it (even once a sync pull has handed
        // it back with jsonb's key order), while the load baseline (tied to the
        // row's previous content) stops matching — reverting to the pre-save
        // text is a real change and persists.
        await database.write(async () => {
          await record.update((n) => {
            n.content = payload.content;
            n.contentText = contentTextFor(payload.content);
          });
        });
        return true;
      }),
    [],
  );

  const titleAutoSave = useAutoSave<TitleSavePayload>({ onSave: handleSaveTitle });
  const contentAutoSave = useAutoSave<ContentSavePayload>({ onSave: handleSaveContent });

  const titleAutoSaveRef = useRef(titleAutoSave);
  const contentAutoSaveRef = useRef(contentAutoSave);
  titleAutoSaveRef.current = titleAutoSave;
  contentAutoSaveRef.current = contentAutoSave;

  const [editorReady, setEditorReady] = useState(false);
  // Shown (as an overlay) from the moment a different note is selected until its
  // content is set into the editor — so the previous note's stale body is never
  // visible during the swap. The editor/WebView itself is never unmounted.
  const [contentLoading, setContentLoading] = useState(false);
  // Set when a note's content fails to load; drives an error overlay so a load
  // failure shows an error instead of revealing the previous note's stale body
  // under the new note's header (autosave stays gated via loadedNoteIdRef).
  const [loadFailed, setLoadFailed] = useState(false);

  // Find-in-note UI state. The WebView (via the injected engine) is the source of
  // truth for matches; findMatch just mirrors the counts it posts back.
  const [findVisible, setFindVisible] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatch, setFindMatch] = useState<FindResult>({ current: 0, total: 0 });

  const handleEditorChange = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    // Guard: only persist edits for the note whose content is actually loaded
    // into the editor. Spurious onChange emissions during note switches (or any
    // tentap internal transition) would otherwise read stale editor JSON and
    // save it to the wrong note — the exact incident that corrupted data in
    // prod on 2026-04-24.
    const loaded = loadedNoteIdRef.current;
    if (!loaded || loaded !== noteIdRef.current) return;
    editor
      .getJSON()
      .then((json: object) => {
        // Re-check after the async boundary; the user may have switched notes
        // while getJSON() was in flight.
        if (loadedNoteIdRef.current !== loaded || noteIdRef.current !== loaded) return;
        contentAutoSaveRef.current?.trigger({
          noteId: loaded,
          content: serializeEditorContent(json as TipTapDoc),
        });
      })
      .catch((err: unknown) => {
        console.warn("Editor getJSON failed:", err);
      });
  }, []);

  const editorRef = useRef<ReturnType<typeof useEditorBridge> | null>(null);
  const editor = useEditorBridge({
    autofocus: false,
    avoidIosKeyboard: false,
    bridgeExtensions: EDITOR_BRIDGE_EXTENSIONS,
    initialContent: "",
    // A file:// base URL lets the editor show cached attachment images
    // (ADR-0086); see NoteEditor for the WebView's file access.
    webviewBaseURL: editorWebViewBaseUrl(),
    // Styles the formatting toolbar, shown at all times (PrimeTestLab 11035 S-02).
    theme: editorTheme,
    onChange: handleEditorChange,
  });
  editorRef.current = editor;

  // The size label on each file card (PrimeTestLab 11035 S-04), rebuilt as the
  // open note's attachments change. TenTap keeps an injected stylesheet across
  // a WebView reload and queues it until the page can take it.
  const attachmentSizes = useNoteAttachmentSizes(note?.id);
  const attachmentSizeCss = useMemo(
    () => buildAttachmentSizeCss(attachmentSizes),
    [attachmentSizes],
  );
  useEffect(() => {
    editorRef.current?.injectCSS(attachmentSizeCss, ATTACHMENT_SIZES_CSS_TAG);
  }, [attachmentSizeCss]);

  // An empty note's placeholder, which TenTap writes in English. TenTap's setPlaceholder
  // changes the attribute its stylesheet reads, but WebKit keeps drawing the old text.
  const editorPlaceholder = t("native.editor.placeholder");
  useEffect(() => {
    editorRef.current?.injectCSS(
      `.is-editor-empty:first-child::before { content: ${JSON.stringify(editorPlaceholder)}; }`,
      PLACEHOLDER_CSS_TAG,
    );
  }, [editorPlaceholder]);

  // Whether each image in the note rendered (ADR-0086), for screen readers and
  // the E2E checks. Reached through a ref by the load effect, which must not
  // depend on it.
  const imageStatus = useImageRenderStatus(editor, editorReady);
  const refreshImageStatusRef = useRef(imageStatus.refresh);
  refreshImageStatusRef.current = imageStatus.refresh;

  // Gate content loads on tentap's real readiness signal instead of polling
  // editor.getJSON(). A resolved getJSON() only proves the WebView bridge can
  // round-trip a message — NOT that the ProseMirror view is mounted and able to
  // accept setContent. On macOS that gap left the very first setContent silently
  // dropped, so notes opened blank even though their content was present and
  // valid in the DB (issue #551). `isReady` flips true off the web editor's
  // onCreate state update, which is the first instant setContent is honoured.
  // (This is the same signal the library's own useBridgeState hook reads; we
  // subscribe directly and unsubscribe once ready to avoid re-rendering the
  // panel on every keystroke.)
  useEffect(() => {
    if (editorReady) return;
    if (editor.getEditorState().isReady) {
      setEditorReady(true);
      return;
    }
    return editor._subscribeToEditorStateUpdate((state) => {
      if (state.isReady) setEditorReady(true);
    });
  }, [editor, editorReady]);

  // Full find reset — clears the bar, query, counts, and WebView highlights.
  // Used on note switch / no-note (highlights point at the outgoing note's DOM)
  // and on explicit close.
  const resetFind = useCallback(() => {
    if (findDebounceRef.current) clearTimeout(findDebounceRef.current);
    pendingFindQueryRef.current = null;
    setFindVisible(false);
    setFindQuery("");
    setFindMatch({ current: 0, total: 0 });
    editorRef.current?.webviewRef.current?.injectJavaScript(findClearJS());
  }, []);

  // Sync local state when a different note is loaded.
  useEffect(() => {
    if (!editorReady) return;

    if (note && note.id !== noteIdRef.current) {
      // Flush pending autosaves BEFORE switching the noteId refs so any
      // still-in-flight save goes through with the previous note's payload
      // (which already carries that note's id, so it lands on the right row).
      titleAutoSaveRef.current?.flush();
      contentAutoSaveRef.current?.flush();

      resetFind(); // highlights point at the outgoing note's DOM

      noteIdRef.current = note.id;
      loadedNoteIdRef.current = null; // gate autosave until setContent completes
      setContentLoading(true); // overlay the editor until setContent() lands
      setLoadFailed(false);
      setTitle(toTitleInputValue(note.title));

      const storedContent = note.content;
      const rawContent = storedContent || "";
      let cancelled = false;
      const targetNoteId = note.id;

      const markLoaded = () => {
        if (cancelled) return;
        // Only flip the gate if the user hasn't switched notes again while we
        // were loading; otherwise another effect run is already handling the
        // newer note.
        if (noteIdRef.current === targetNoteId) {
          loadedNoteIdRef.current = targetNoteId;
          setContentLoading(false);
        }
      };

      // This note's baseline: serialisations of the stored content it was
      // loaded from that a save may write back without changing anything.
      const serializations: string[] = [];
      const addBaselineSerialization = (serialize: () => string) => {
        try {
          serializations.push(serialize());
          rememberContentBaseline(contentBaselinesRef.current, targetNoteId, {
            stored: storedContent,
            serializations: [...serializations],
          });
        } catch (err) {
          console.warn("[note-editor] baseline serialisation failed", err);
        }
      };

      // setContent() only posts a message to the WebView, and the web editor
      // answers it with a content-update — so opening the gate right after
      // setContent let that echo through as an "edit" (issue #654). Read the
      // editor back first: setContent and getJSON share tentap's single
      // postMessage channel, so the reply reflects the loaded document, and its
      // serialised form joins this note's baseline. The echo then either
      // arrives while the gate is still closed or serialises to the baseline;
      // neither writes. A failed or timed-out read still opens the gate — never
      // a stuck note. Saves to a structured or empty note are then checked
      // against the converter's own serialisation, recorded before setContent;
      // legacy plain text has none (ProseMirror's HTML parse decides its
      // shape), so for it only the stored-content comparison remains.
      const seedBaselineAndMarkLoaded = async () => {
        const json = await withTimeout<object | null>(
          editorRef.current?.getJSON() ?? Promise.resolve(null),
          BASELINE_READ_TIMEOUT_MS,
          null,
        );
        if (cancelled || noteIdRef.current !== targetNoteId) return;
        if (json) addBaselineSerialization(() => serializeEditorContent(json as TipTapDoc));
        markLoaded();
      };

      (async () => {
        try {
          const load = classifyNoteContent(rawContent);
          if (load.kind === "empty") {
            addBaselineSerialization(() => serializeLoadedDoc({ type: "doc", content: [] }));
            editorRef.current?.setContent("");
            await seedBaselineAndMarkLoaded();
            return;
          }
          if (load.kind === "html") {
            editorRef.current?.setContent(load.html);
            await seedBaselineAndMarkLoaded();
            return;
          }
          const tiptapDoc = contentToTiptap(load.value);
          addBaselineSerialization(() => serializeLoadedDoc(tiptapDoc));
          // Resolve image URLs defensively, each reference bounded by a
          // timeout so a never-settling signed-URL fetch can't strand the
          // loading overlay: a resolution failure/timeout degrades that one
          // image or link to a placeholder rather than blanking the whole
          // (otherwise valid) note, and never costs a cached image its local
          // src (ADR-0086), which resolves with no network.
          const resolved = await resolveImageUrlsOrFallback(
            tiptapDoc,
            withResolveTimeout(resolveAttachmentSrc, RESOLVE_TIMEOUT_MS),
          );
          if (cancelled || noteIdRef.current !== targetNoteId) return;
          // A doc with no blocks (a stored `{"type":"doc","content":[]}`) goes
          // in as one empty paragraph, which is what the editor can hold.
          editorRef.current?.setContent(toEditorDoc(resolved));
          refreshImageStatusRef.current();
          await seedBaselineAndMarkLoaded();
        } catch (err) {
          // Intentionally do NOT call editor.setContent("") or markLoaded()
          // here. Wiping the editor would only cosmetically clear the WebView;
          // calling markLoaded would open the autosave gate, allowing the
          // editor's empty bootstrap onChange to persist an empty BlockNote
          // and overwrite real DB content. The 2026-04-24 and 2026-04-27
          // incidents both took this exact path. Leaving the gate closed on
          // load failure means a stuck editor (the user can close+reopen),
          // never a destructively-persisted empty doc.
          console.warn(
            "[note-editor] content load failed; leaving autosave gated",
            `noteId=${targetNoteId}`,
            err,
          );
          // Swap the loading spinner for an error overlay (not the editor "as
          // is") so a load failure never reveals the previous note's body under
          // the new note's header. The autosave stays gated above.
          if (!cancelled && noteIdRef.current === targetNoteId) {
            setContentLoading(false);
            setLoadFailed(true);
          }
        }
      })();

      return () => {
        cancelled = true;
      };
    } else if (!note) {
      titleAutoSaveRef.current?.flush();
      contentAutoSaveRef.current?.flush();
      resetFind();
      noteIdRef.current = undefined;
      loadedNoteIdRef.current = null;
      setContentLoading(false);
      setLoadFailed(false);
      setTitle("");
      try {
        editorRef.current?.setContent("");
      } catch {
        // Editor not ready — safe to ignore
      }
    }
    // `editor` is intentionally NOT a dependency here. useEditorBridge returns a
    // NEW object every render, so depending on it re-ran this effect on every
    // render — cancelling an in-flight async content resolve (via the cleanup's
    // `cancelled = true`) and stranding the loading overlay for notes whose
    // resolution didn't finish within a single microtask (attachment notes). The
    // live editor is read through editorRef.current instead.
  }, [note?.id, editorReady, resetFind]);

  const handleAttachmentReady = useCallback(
    async (attachment: Attachment) => {
      // Only append if the editor is actually loaded with the right note.
      const active = loadedNoteIdRef.current;
      if (!active || active !== noteIdRef.current) return;
      try {
        const node = await buildInsertNode(attachment);
        const currentJson = (await editor.getJSON()) as TipTapDoc;
        if (loadedNoteIdRef.current !== active || noteIdRef.current !== active) return;
        const appended: TipTapDoc = {
          type: "doc",
          content: [...(currentJson.content ?? []), node],
        };
        editor.setContent(appended);
        refreshImageStatusRef.current();
        // setContent doesn't reliably trigger onChange in tentap. Persist
        // directly, addressing the note by id rather than via the prop closure
        // so a mid-flight note switch can't reroute the write. Supersede any
        // pending pre-attachment autosave first — otherwise its 800 ms debounce
        // would fire later with stale content and strand the inline reference.
        const serialized = serializeEditorContent(appended);
        // Queued behind the note's earlier content writes, like handleSaveContent,
        // so a save that removes the attachment again is compared against the
        // row this write produced, not the one before it.
        await queueNoteWrite(contentWriteQueuesRef.current, active, async () => {
          const record = await database.get<Note>("notes").find(active);
          await database.write(async () => {
            await record.update((n) => {
              n.content = serialized;
              n.contentText = contentTextFor(serialized);
            });
          });
        });
        // Cancel after the authoritative write completes — `setContent(appended)`
        // may have synchronously fired tentap's onChange, which then async-resolves
        // a fresh `trigger()` past the cancel. Clearing once the explicit write
        // has landed guarantees no redundant debounced rewrite remains scheduled.
        contentAutoSaveRef.current?.cancel();
      } catch (err) {
        console.warn("Failed to insert attachment inline:", err);
      }
    },
    [editor],
  );

  // Flush pending autosaves on unmount.
  useEffect(() => {
    return () => {
      titleAutoSaveRef.current?.flush();
      contentAutoSaveRef.current?.flush();
      if (findDebounceRef.current) clearTimeout(findDebounceRef.current);
    };
  }, []);

  const handleTitleChange = useCallback((text: string) => {
    setTitle(text);
    const active = loadedNoteIdRef.current;
    if (!active || active !== noteIdRef.current) return;
    titleAutoSaveRef.current?.trigger({ noteId: active, title: text });
  }, []);

  // --- Find in note ---------------------------------------------------------
  // Cmd+F is captured natively (DraftoMenuManager) and forwarded here as a
  // findSignal. Highlight/scroll is driven by injecting the find engine into the
  // tentap WebView; match counts come back via handleEditorMessage. Nothing here
  // mutates note content — the CSS Custom Highlight overlay leaves the DOM alone.
  const injectFind = useCallback((js: string) => {
    editorRef.current?.webviewRef.current?.injectJavaScript(js);
  }, []);

  const handleFindChange = useCallback(
    (query: string) => {
      setFindQuery(query);
      // Debounce the (full-document) search; the input stays responsive.
      if (findDebounceRef.current) clearTimeout(findDebounceRef.current);
      pendingFindQueryRef.current = query;
      findDebounceRef.current = setTimeout(() => {
        pendingFindQueryRef.current = null;
        injectFind(findSearchJS(query));
      }, 150);
    },
    [injectFind],
  );

  // Runs a search still waiting on its debounce, and reports whether it did. That
  // search lands on the first match, so a step that arrives before it (Return typed
  // straight after the query) must not step too, or it walks the previous query's matches.
  const flushPendingFind = useCallback(() => {
    const query = pendingFindQueryRef.current;
    if (query === null) return false;
    if (findDebounceRef.current) clearTimeout(findDebounceRef.current);
    pendingFindQueryRef.current = null;
    injectFind(findSearchJS(query));
    return true;
  }, [injectFind]);

  const handleFindNext = useCallback(() => {
    if (flushPendingFind()) return;
    injectFind(findStepJS("next"));
  }, [flushPendingFind, injectFind]);

  const handleFindPrev = useCallback(() => {
    if (flushPendingFind()) return;
    injectFind(findStepJS("prev"));
  }, [flushPendingFind, injectFind]);

  const handleFindClose = useCallback(() => {
    resetFind();
  }, [resetFind]);

  const { handleMessage: handleImageStatusMessage } = imageStatus;
  const handleEditorMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const result = parseFindResult(event);
      if (result) setFindMatch(result);
      handleImageStatusMessage(event);
    },
    [handleImageStatusMessage],
  );

  // React to native Find menu commands. Every command opens the bar (only when a
  // note is loaded); next/prev also step. Refocus on repeated Cmd+F is handled by
  // FindBar via focusSignal (the nonce).
  useEffect(() => {
    if (!findSignal || findSignal.nonce === lastFindNonceRef.current) return;
    lastFindNonceRef.current = findSignal.nonce;
    if (!noteIdRef.current) return; // no note selected — nothing to find
    setFindVisible(true);
    if (findSignal.command === "next") handleFindNext();
    else if (findSignal.command === "prev") handleFindPrev();
  }, [findSignal, handleFindNext, handleFindPrev]);

  const saveStatusKey: SaveStatusKey | null =
    titleAutoSave.status === "saving" || contentAutoSave.status === "saving"
      ? "saving"
      : titleAutoSave.status === "error" || contentAutoSave.status === "error"
        ? "error"
        : titleAutoSave.status === "saved" || contentAutoSave.status === "saved"
          ? "saved"
          : null;
  const statusConfig = saveStatusKey ? saveStatusConfig[saveStatusKey] : null;

  // The editor (and its tentap WebView) is mounted ONCE and never unmounted.
  // On macOS (New Arch / Fabric + react-native-webview) an unmounted WKWebView is
  // recycled rather than destroyed, and remounting it strands the editor on the
  // previously-loaded note's stale DOM — the note-switch bug. So note content is
  // swapped via editor.setContent() on the live WebView (the load effect), and the
  // select / loading / not-found states render as OVERLAYS on top of the editor
  // rather than early-returns that would unmount it.
  return (
    <View style={styles.container}>
      {note && (
        <View style={styles.header}>
          <View style={styles.titleRow}>
            <TextInput
              style={styles.titleInput}
              value={title}
              onChangeText={handleTitleChange}
              placeholder={t("notes.untitled")}
              placeholderTextColor={semantic.fgSubtle}
            />
            {statusConfig && <Badge variant={statusConfig.variant} label={t(statusConfig.label)} />}
          </View>

          <View style={styles.metadataRow}>
            <View style={styles.metadataItem}>
              <CalendarIcon size={14} color={semantic.fgSubtle} />
              <Text style={styles.metadataText}>
                {t("editor.created", { time: formatRelativeTime(note.createdAt, { i18n }) })}
              </Text>
            </View>
            <View style={styles.metadataItem}>
              <ClockIcon size={14} color={semantic.fgSubtle} />
              <Text style={styles.metadataText}>
                {t("editor.modified", { time: formatRelativeTime(note.updatedAt, { i18n }) })}
              </Text>
            </View>
          </View>
        </View>
      )}

      <View style={styles.editorContainer}>
        <NoteEditor editor={editor} onMessage={handleEditorMessage} />
        <ImageRenderStatus images={imageStatus.images} />
        {findVisible && note && (
          <FindBar
            query={findQuery}
            match={findMatch}
            onChangeQuery={handleFindChange}
            onNext={handleFindNext}
            onPrev={handleFindPrev}
            onClose={handleFindClose}
            focusSignal={findSignal?.nonce ?? 0}
          />
        )}
      </View>

      {note && <AttachmentPicker noteId={note.id} onAttachmentReady={handleAttachmentReady} />}

      {!noteId && (
        <View style={styles.overlay}>
          <EmptyState
            icon="✏️"
            title={t("notes.select")}
            subtitle={t("native.mac.selectNoteHint")}
          />
        </View>
      )}

      {noteId && (loading || !editorReady || contentLoading) && (
        <View style={styles.overlay}>
          <ActivityIndicator size="small" color={colors.primary[600]} />
        </View>
      )}

      {noteId && !loading && !note && (
        <View style={styles.overlay}>
          <EmptyState
            icon="🔍"
            title={t("errors.noteNotFound")}
            subtitle={t("native.mac.noteNotFoundHint")}
          />
        </View>
      )}

      {noteId && !loading && note && loadFailed && (
        <View style={styles.overlay}>
          <EmptyState
            icon="⚠️"
            title={t("native.mac.noteLoadFailed")}
            subtitle={t("native.mac.noteLoadFailedHint")}
          />
        </View>
      )}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: semantic.bg,
    },
    loadingContainer: {
      alignItems: "center",
      justifyContent: "center",
    },
    // Covers the always-mounted editor for the select / loading / not-found
    // states (the editor is never unmounted — see the render note).
    overlay: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: semantic.bg,
    },
    header: {
      backgroundColor: semantic.bgSubtle,
      paddingHorizontal: spacing["2xl"],
      paddingVertical: spacing.lg,
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.md,
    },
    titleInput: {
      flex: 1,
      fontSize: fontSizes["3xl"],
      fontWeight: "700",
      color: semantic.fg,
      fontFamily: fontFamily.sans,
      padding: 0,
    },
    metadataRow: {
      flexDirection: "row",
      // Both dates don't fit side by side in every language at the window's minimum width.
      flexWrap: "wrap",
      alignItems: "center",
      columnGap: spacing.lg,
      rowGap: spacing["2xs"],
      marginTop: spacing.sm,
    },
    metadataItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.xs,
    },
    metadataText: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      fontFamily: fontFamily.sans,
    },
    editorContainer: {
      flex: 1,
      minHeight: 0,
    },
  });
