import { useState, useMemo } from "react";
import { View, Text, Pressable, StyleSheet, ActivityIndicator, Alert } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { storageFullMessage, wouldExceedQuota } from "@drafto/shared";

import { errorText } from "@/lib/user-message";
import { PhotoPermissionError } from "@/lib/photo-permission-error";
import { useTranslation } from "@/hooks/use-translation";
import {
  discardRefusedAttachment,
  fetchStorageUsage,
  pickImage,
  pickDocument,
  queueAttachment,
  uploadAttachment,
} from "@/lib/data";
import { useAuth } from "@/providers/auth-provider";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useToast } from "@/components/toast";
import { fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Attachment } from "@/db";

interface AttachmentPickerProps {
  noteId: string;
  /** Inserts the attachment into the note. Awaited before the picker settles. */
  onAttachmentReady?: (attachment: Attachment) => void | Promise<void>;
}

export function AttachmentPicker({ noteId, onAttachmentReady }: AttachmentPickerProps) {
  const { user } = useAuth();
  const { sync } = useDatabase();
  const { isConnected } = useNetworkStatus();
  const { showToast } = useToast();
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const [uploading, setUploading] = useState(false);

  const handlePick = async (picker: typeof pickImage | typeof pickDocument) => {
    if (!user || uploading) return;

    try {
      const file = await picker();
      if (!file) return;

      setUploading(true);

      // A full account (issue #794) is told so up front, instead of saving a file
      // the server will refuse. Offline, or when usage can't be read, the upload
      // queue's own check and the database decide.
      if (isConnected) {
        const usage = await fetchStorageUsage();
        if (usage && wouldExceedQuota(usage, file.fileSize)) {
          showToast(storageFullMessage(usage.usedBytes, usage.quotaBytes, i18n), "warning");
          return;
        }
      }

      // Always save locally first, so the file survives a failed or offline upload.
      const attachment = await queueAttachment(user.id, noteId, file);

      // Upload just this file rather than awaiting a full sync. A sync also
      // pushes and pulls every table before returning, which left the note body
      // empty for seconds; and when a sync was already running it returned at
      // once, so "Attachment uploaded" showed for a file that hadn't uploaded.
      const uploaded = isConnected ? await uploadAttachment(attachment) : false;

      // Refused for the storage quota: it never reaches the server and is never
      // retried, so the note doesn't reference it (same as desktop), and nothing
      // else needs the record or its local copy. Keep the message for the toast.
      const storageFullError = attachment.isStorageFull
        ? // The queue stored its message in English, with the numbers it read.
          (i18n.locale === "en" && attachment.uploadError) || storageFullMessage(null, null, i18n)
        : null;
      if (storageFullError !== null) {
        await discardRefusedAttachment(attachment);
      } else {
        await onAttachmentReady?.(attachment);
      }

      // Retry anything still queued (e.g. this file, if its upload failed) and
      // push, without holding up the editor. The editor also syncs after writing
      // the note; concurrent sync() calls coalesce in the database provider.
      void sync();

      if (uploaded) {
        showToast(t("native.attachment.uploaded"), "success");
      } else if (storageFullError !== null) {
        // Refused for the storage quota: not retried, so don't promise a retry.
        showToast(storageFullError, "warning");
      } else if (isConnected) {
        showToast(t("native.attachment.willRetry"), "warning");
      } else {
        showToast(t("native.attachment.savedOffline"), "info");
      }
    } catch (err) {
      const message = errorText(err, "native.attachment.failed", i18n);
      if (err instanceof PhotoPermissionError) {
        Alert.alert(t("native.attachment.permissionTitle"), message);
      } else {
        showToast(message, "warning");
      }
    } finally {
      setUploading(false);
    }
  };

  if (uploading) {
    return (
      <View style={styles.container}>
        <ActivityIndicator size="small" color={semantic.accentSubtleText} />
        <Text style={styles.uploadingText}>{t("native.notes.saving")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Pressable
        style={styles.button}
        onPress={() => handlePick(pickImage)}
        accessibilityLabel={t("native.attachment.addImage")}
        accessibilityRole="button"
      >
        <Ionicons name="image-outline" size={20} color={semantic.accentSubtleText} />
        <Text style={styles.buttonText}>{t("native.attachment.image")}</Text>
      </Pressable>
      <Pressable
        style={styles.button}
        onPress={() => handlePick(pickDocument)}
        accessibilityLabel={t("native.attachment.addFile")}
        accessibilityRole="button"
      >
        <Ionicons name="document-outline" size={20} color={semantic.accentSubtleText} />
        <Text style={styles.buttonText}>{t("native.attachment.file")}</Text>
      </Pressable>
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: semantic.border,
      backgroundColor: semantic.bg,
    },
    button: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: radii.md,
      backgroundColor: semantic.accentSubtleBg,
    },
    buttonText: {
      fontSize: fontSizes.base,
      fontWeight: "500",
      color: semantic.accentSubtleText,
    },
    uploadingText: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
      marginLeft: spacing.sm,
    },
  });
