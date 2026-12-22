"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import type { Block, BlockNoteEditor } from "@blocknote/core";
import "@blocknote/mantine/style.css";
import { useTheme } from "@/hooks/use-theme";
import { useTranslation } from "@/hooks/use-translation";
import {
  toAttachmentUrl,
  MAX_FILE_SIZE,
  BUCKET_NAME,
  FILE_TOO_LARGE_MESSAGE,
  FILE_EMPTY_MESSAGE,
  storageFullMessage,
  storageQuotaErrorFromResponse,
  StorageQuotaError,
  type Translator,
} from "@drafto/shared";
import { useAttachmentUrlResolver } from "@/components/editor/use-attachment-url-resolver";
import { discardRefusedUploadBlock } from "@/components/editor/discard-refused-upload-block";
import { useNoteAttachmentSizes } from "@/components/editor/use-note-attachment-sizes";
import { AttachmentSizeStyles } from "@/components/editor/attachment-size-styles";
import { useEditorDictionary } from "@/components/editor/use-editor-dictionary";
import { describeApiError } from "@/lib/i18n/api-error-copy";
import { createClient } from "@/lib/supabase/client";

interface NoteEditorProps {
  noteId: string;
  initialContent?: Block[];
  onChange?: (content: Block[]) => void;
}

/**
 * The banner text for a failed upload. The error itself stays in English: BlockNote rethrows it
 * and Sentry's filters match on its message.
 */
function describeUploadError(err: Error, i18n: Translator): string {
  if (err instanceof StorageQuotaError) {
    return storageFullMessage(err.usage?.usedBytes, err.usage?.quotaBytes, i18n);
  }
  return describeApiError({ error: err.message }, i18n.t("editor.uploadFailed"), i18n);
}

export function NoteEditor({ noteId, initialContent, onChange }: NoteEditorProps) {
  const { resolvedTheme } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const [uploadError, setUploadError] = useState<Error | null>(null);
  const { attachments, addAttachment } = useNoteAttachmentSizes(noteId);
  // uploadFile is handed to useCreateBlockNote before the editor exists, so it
  // reaches the editor through this ref.
  const editorRef = useRef<BlockNoteEditor | null>(null);
  const uploadFile = useCallback(
    async (file: File, blockId?: string): Promise<string> => {
      setUploadError(null);
      try {
        if (file.size === 0) {
          throw new Error(FILE_EMPTY_MESSAGE);
        }
        if (file.size > MAX_FILE_SIZE) {
          throw new Error(FILE_TOO_LARGE_MESSAGE);
        }

        // Step 1: Request a signed upload URL from the server
        const urlResponse = await fetch(`/api/notes/${noteId}/attachments/upload-url`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || "application/octet-stream",
          }),
        });

        if (!urlResponse.ok) {
          const error = await urlResponse.json().catch(() => null);
          throw (
            storageQuotaErrorFromResponse(urlResponse.status, error) ??
            new Error(error?.error || `Failed to prepare upload (${urlResponse.status})`)
          );
        }

        const { token, filePath } = await urlResponse.json();

        // Step 2: Upload the file directly to Supabase Storage (bypasses Vercel size limit)
        const supabase = createClient();
        const { error: uploadError } = await supabase.storage
          .from(BUCKET_NAME)
          .uploadToSignedUrl(filePath, token, file, {
            contentType: file.type || "application/octet-stream",
          });

        if (uploadError) {
          throw new Error(`Upload failed: ${uploadError.message}`);
        }

        // Step 3: Confirm the upload and create the attachment record
        const confirmResponse = await fetch(`/api/notes/${noteId}/attachments/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filePath,
            fileSize: file.size,
            mimeType: file.type || "application/octet-stream",
          }),
        });

        if (!confirmResponse.ok) {
          const error = await confirmResponse.json().catch(() => null);
          throw (
            storageQuotaErrorFromResponse(confirmResponse.status, error) ??
            new Error(error?.error || `Failed to confirm upload (${confirmResponse.status})`)
          );
        }

        const data = await confirmResponse.json();
        if (typeof data.file_path !== "string" || data.file_path.length === 0) {
          throw new Error("Upload succeeded but no file path was returned");
        }
        addAttachment({
          filePath: data.file_path,
          fileSize: file.size,
          mimeType: file.type || "application/octet-stream",
        });
        return toAttachmentUrl(data.file_path);
      } catch (err) {
        setUploadError(err instanceof Error ? err : new Error("Upload failed"));
        // A storage-full refusal is final: retrying from the same block can't
        // succeed. Take back the placeholder BlockNote made for the file, so the
        // banner above is the only message, but never a block that already has
        // its file (Replace) or the children of a block converted in place.
        // Other failures keep the block, so the user can pick another file.
        const editor = editorRef.current;
        if (err instanceof StorageQuotaError && blockId && editor) {
          discardRefusedUploadBlock(editor, blockId);
        }
        throw err;
      }
    },
    [noteId, addAttachment],
  );

  const resolveFileUrl = useAttachmentUrlResolver();

  const dictionary = useEditorDictionary(i18n.locale);
  const editor = useCreateBlockNote({
    initialContent: initialContent && initialContent.length > 0 ? initialContent : undefined,
    uploadFile,
    resolveFileUrl,
    ...(dictionary && { dictionary }),
  });

  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  return (
    <div data-testid="editor-scroll-container" className="min-h-0 flex-1 overflow-y-auto">
      <AttachmentSizeStyles attachments={attachments} />
      {uploadError && (
        <div
          role="alert"
          data-testid="note-editor-upload-error"
          className="bg-error-bg text-error-text mx-4 mt-2 flex items-start justify-between gap-2 rounded-lg px-4 py-3 text-sm"
        >
          <span>{describeUploadError(uploadError, i18n)}</span>
          <button
            type="button"
            onClick={() => setUploadError(null)}
            className="underline"
            aria-label={t("editor.dismissError")}
          >
            {t("common.dismiss")}
          </button>
        </div>
      )}
      <BlockNoteView
        editor={editor}
        onChange={() => {
          onChange?.(editor.document);
        }}
        theme={resolvedTheme}
      />
    </div>
  );
}
