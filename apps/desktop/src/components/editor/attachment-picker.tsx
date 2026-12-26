import { useState, useMemo } from "react";
import { View, Text, Pressable, StyleSheet, ActivityIndicator, Alert } from "react-native";
import { storageFullMessage, wouldExceedQuota } from "@drafto/shared";
import { errorText } from "@drafto/shared/i18n/user-message";

import {
  discardRefusedAttachment,
  fetchStorageUsage,
  pickImage,
  pickDocument,
  queueAttachment,
} from "@/lib/data";
import { useAuth } from "@/providers/auth-provider";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useTranslation } from "@/hooks/use-translation";
import { fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Attachment } from "@/db";

interface AttachmentPickerProps {
  noteId: string;
  onAttachmentReady?: (attachment: Attachment) => void;
}

export function AttachmentPicker({ noteId, onAttachmentReady }: AttachmentPickerProps) {
  const { user } = useAuth();
  const { sync } = useDatabase();
  const { isConnected } = useNetworkStatus();
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const [uploading, setUploading] = useState(false);

  const handlePick = async (picker: typeof pickImage | typeof pickDocument) => {
    if (!user || uploading) return;

    try {
      const file = await picker();
      if (!file) return;

      setUploading(true);

      // Storage quota pre-check (issue #794): a file that can't fit is never saved or
      // queued. Unknown usage skips it; the server refuses the upload either way.
      if (isConnected) {
        const usage = await fetchStorageUsage();
        if (usage && wouldExceedQuota(usage, file.fileSize)) {
          Alert.alert(
            t("native.mac.storageFullTitle"),
            storageFullMessage(usage.usedBytes, usage.quotaBytes, i18n),
          );
          return;
        }
      }

      // Always save locally first, then try uploading
      const attachment = await queueAttachment(user.id, noteId, file);

      if (isConnected) {
        // Trigger sync to upload immediately
        await sync();

        if (attachment.isStorageFull) {
          // Refused for the quota: it never reaches the server and is never retried,
          // so the note doesn't reference it. DatabaseProvider owns the alert: the
          // sync's upload run counted this refusal and reported it. Nothing else
          // needs the record or its local copy, so drop both.
          await discardRefusedAttachment(attachment);
          return;
        }
      }

      onAttachmentReady?.(attachment);
    } catch (err) {
      Alert.alert(
        t("native.mac.attachmentErrorTitle"),
        errorText(err, "native.attachment.failed", i18n),
      );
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
        <Text style={styles.buttonIcon}>🖼</Text>
        <Text style={styles.buttonText}>{t("native.attachment.image")}</Text>
      </Pressable>
      <Pressable
        style={styles.button}
        onPress={() => handlePick(pickDocument)}
        accessibilityLabel={t("native.attachment.addFile")}
        accessibilityRole="button"
      >
        <Text style={styles.buttonIcon}>📎</Text>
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
    buttonIcon: {
      fontSize: fontSizes.base,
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
