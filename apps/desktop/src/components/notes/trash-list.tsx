import { useMemo, useCallback } from "react";
import { View, Text, Pressable, StyleSheet, ActivityIndicator, ScrollView } from "react-native";
import { dateLocale, displayNoteTitle } from "@drafto/shared";

import { useTranslation } from "@/hooks/use-translation";
import { useTrashedNotes } from "@/hooks/use-trashed-notes";
import { database, Note } from "@/db";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import { useTheme } from "@/providers/theme-provider";
import { EmptyState } from "@/components/ui/empty-state";

export function TrashList() {
  const { notes, loading } = useTrashedNotes();
  const i18n = useTranslation();
  const { t, locale } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  const handleRestore = useCallback(async (note: Note) => {
    try {
      await database.write(async () => {
        await note.update((n) => {
          n.isTrashed = false;
          n.trashedAt = null;
        });
      });
    } catch (err) {
      console.error("Failed to restore note:", err);
    }
  }, []);

  const handleDeletePermanently = useCallback(async (note: Note) => {
    try {
      await database.write(async () => {
        await note.markAsDeleted();
      });
    } catch (err) {
      console.error("Failed to delete note:", err);
    }
  }, []);

  if (loading) {
    return (
      <View style={[styles.container, styles.loadingContainer]}>
        <ActivityIndicator size="small" color={colors.primary[600]} />
      </View>
    );
  }

  if (notes.length === 0) {
    return (
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>{t("trash.title")}</Text>
        </View>
        <EmptyState
          icon="🗑️"
          title={t("native.trash.emptyTitle")}
          subtitle={t("native.trash.emptyHint")}
        />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{t("trash.title")}</Text>
        <Text style={styles.headerCount}>{notes.length}</Text>
      </View>

      <ScrollView style={styles.list}>
        {notes.map((note) => (
          <View key={note.id} style={styles.noteItem}>
            <Text style={styles.noteTitle} numberOfLines={1}>
              {displayNoteTitle(note.title, i18n)}
            </Text>
            {note.trashedAt && (
              <Text style={styles.noteDate}>
                {t("native.mac.trashedOn", {
                  date: note.trashedAt.toLocaleDateString(dateLocale(locale)),
                })}
              </Text>
            )}
            <View style={styles.actions}>
              <Pressable
                style={({ pressed }) => [styles.restoreButton, pressed && styles.buttonPressed]}
                onPress={() => handleRestore(note)}
              >
                <Text style={styles.restoreText}>{t("trash.restore")}</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [styles.deleteButton, pressed && styles.buttonPressed]}
                onPress={() => handleDeletePermanently(note)}
              >
                <Text style={styles.deleteText}>{t("native.mac.deleteFromTrash")}</Text>
              </Pressable>
            </View>
          </View>
        ))}
      </ScrollView>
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
    header: {
      flexDirection: "row",
      alignItems: "center",
      padding: spacing.md,
      paddingHorizontal: spacing.lg,
      borderBottomWidth: 1,
      borderBottomColor: semantic.border,
      gap: spacing.sm,
    },
    headerTitle: {
      fontSize: fontSizes.md,
      fontWeight: "600",
      color: semantic.fgMuted,
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    headerCount: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      backgroundColor: semantic.bgMuted,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing["2xs"],
      borderRadius: radii.md,
      overflow: "hidden",
    },
    list: {
      flex: 1,
    },
    noteItem: {
      padding: spacing.md,
      paddingHorizontal: spacing.lg,
      borderBottomWidth: 1,
      borderBottomColor: semantic.border,
    },
    noteTitle: {
      fontSize: fontSizes.base,
      fontWeight: "500",
      color: semantic.fg,
    },
    noteDate: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      marginTop: spacing["2xs"],
    },
    actions: {
      flexDirection: "row",
      gap: spacing.sm,
      marginTop: spacing.sm,
    },
    restoreButton: {
      paddingVertical: spacing.xs,
      paddingHorizontal: spacing.md,
      borderRadius: radii.sm,
      backgroundColor: semantic.bgMuted,
    },
    deleteButton: {
      paddingVertical: spacing.xs,
      paddingHorizontal: spacing.md,
      borderRadius: radii.sm,
      backgroundColor: semantic.errorBg,
    },
    buttonPressed: {
      opacity: 0.7,
    },
    restoreText: {
      fontSize: fontSizes.sm,
      fontWeight: "500",
      color: colors.primary[600],
    },
    deleteText: {
      fontSize: fontSizes.sm,
      fontWeight: "500",
      color: semantic.errorText,
    },
  });
