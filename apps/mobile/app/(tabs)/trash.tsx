import { useMemo, useCallback } from "react";
import {
  Text,
  View,
  FlatList,
  Alert,
  Pressable,
  RefreshControl,
  StyleSheet,
  type AlertButton,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Q } from "@nozbe/watermelondb";

import { dateLocale, displayNoteTitle } from "@drafto/shared";

import { errorText } from "@/lib/user-message";
import { useTranslation } from "@/hooks/use-translation";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useTrashedNotes } from "@/hooks/use-trashed-notes";
import { usePullToRefresh } from "@/hooks/use-pull-to-refresh";
import { useSwipeHint } from "@/hooks/use-swipe-hint";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { trashMenuButtons } from "@/lib/trash-menu-buttons";
import { SwipeableRow } from "@/components/swipeable-row";
import { SwipeHint } from "@/components/swipe-hint";
import { ListSkeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { colors, fontSizes, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Note, Attachment } from "@/db";
import type { SwipeAction } from "@/components/swipeable-row";

export default function TrashScreen() {
  const { database, sync } = useDatabase();
  const { refreshing, onRefresh } = usePullToRefresh(sync);
  const { notes, loading } = useTrashedNotes();
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const swipeHint = useSwipeHint("trash", notes[0]?.id);
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // A centred column on a wide window (iPad, iPhone Duo unfolded; ADR-0119).
  const { columnStyle } = useReadableLayout();
  const listContentStyle = useMemo(() => [styles.list, columnStyle], [styles.list, columnStyle]);

  const restoreNote = useCallback(
    async (id: string) => {
      try {
        const note = await database.get<Note>("notes").find(id);
        await database.write(async () => {
          await note.update((record) => {
            record.isTrashed = false;
            record.trashedAt = null;
          });
        });
        sync();
      } catch (err) {
        Alert.alert(i18n.t("native.error"), errorText(err, "native.trash.restoreFailed", i18n));
      }
    },
    [database, sync, i18n],
  );

  const handleRestore = useCallback(
    (id: string, title: string) => {
      Alert.alert(
        i18n.t("native.trash.restoreTitle"),
        i18n.t("native.trash.restoreMessage", { title: displayNoteTitle(title, i18n) }),
        [
          { text: i18n.t("common.cancel"), style: "cancel" },
          { text: i18n.t("trash.restore"), onPress: () => restoreNote(id) },
        ],
      );
    },
    [restoreNote, i18n],
  );

  const handleDeletePermanent = useCallback(
    (id: string, title: string) => {
      Alert.alert(
        i18n.t("native.trash.deleteTitle"),
        i18n.t("native.trash.deleteMessage", { title: displayNoteTitle(title, i18n) }),
        [
          { text: i18n.t("common.cancel"), style: "cancel" },
          {
            text: i18n.t("notes.delete"),
            style: "destructive",
            onPress: async () => {
              try {
                const note = await database.get<Note>("notes").find(id);
                const attachments = await database
                  .get<Attachment>("attachments")
                  .query(Q.where("note_id", id))
                  .fetch();
                await database.write(async () => {
                  for (const attachment of attachments) {
                    await attachment.markAsDeleted();
                  }
                  await note.markAsDeleted();
                });
                sync();
              } catch (err) {
                Alert.alert(
                  i18n.t("native.error"),
                  errorText(err, "native.trash.deleteFailed", i18n),
                );
              }
            },
          },
        ],
      );
    },
    [database, sync, i18n],
  );

  // The tap path to both actions, for anyone who doesn't swipe. Restore is
  // undoable, so picking it here is the confirmation; deleting still asks.
  const openNoteMenu = useCallback(
    (id: string, title: string) => {
      const restore: AlertButton = {
        text: i18n.t("trash.restore"),
        onPress: () => restoreNote(id),
      };
      const deleteForever: AlertButton = {
        text: i18n.t("native.trash.deleteMenuItem"),
        style: "destructive",
        onPress: () => handleDeletePermanent(id, title),
      };
      const cancel: AlertButton = { text: i18n.t("common.cancel"), style: "cancel" };
      Alert.alert(
        displayNoteTitle(title, i18n),
        undefined,
        trashMenuButtons(restore, deleteForever, cancel),
        {
          cancelable: true,
        },
      );
    },
    [restoreNote, handleDeletePermanent, i18n],
  );

  const renderNote = ({ item }: { item: Note }) => {
    const trashedDate = item.trashedAt
      ? item.trashedAt.toLocaleDateString(dateLocale(i18n.locale))
      : "";

    const leftActions: SwipeAction[] = [
      {
        icon: "arrow-undo-outline",
        label: i18n.t("native.trash.restoreAction"),
        color: colors.white,
        backgroundColor: colors.success,
        onPress: () => handleRestore(item.id, item.title),
      },
    ];

    const rightActions: SwipeAction[] = [
      {
        icon: "trash-outline",
        label: i18n.t("native.trash.deleteAction"),
        color: colors.white,
        backgroundColor: colors.error,
        onPress: () => handleDeletePermanent(item.id, item.title),
      },
    ];

    return (
      <SwipeableRow
        leftActions={leftActions}
        rightActions={rightActions}
        peek={item.id === swipeHint.peekRowId}
        onPeekEnd={swipeHint.endPeek}
        onOpen={swipeHint.dismiss}
      >
        {(accessibility) => (
          <Pressable
            {...accessibility}
            accessibilityRole="button"
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={() => openNoteMenu(item.id, item.title)}
          >
            <Ionicons
              name="document-text-outline"
              size={20}
              color={semantic.fgSubtle}
              style={styles.rowIcon}
            />
            <View style={styles.rowContent}>
              <Text style={styles.rowText} numberOfLines={1}>
                {displayNoteTitle(item.title, i18n)}
              </Text>
              {trashedDate ? (
                <Text style={styles.rowDate} numberOfLines={1}>
                  {i18n.t("native.trash.trashedOn", { date: trashedDate })}
                </Text>
              ) : null}
            </View>
          </Pressable>
        )}
      </SwipeableRow>
    );
  };

  if (loading) {
    return <ListSkeleton variant="trash" />;
  }

  return (
    <View style={styles.container}>
      {notes.length === 0 ? (
        <EmptyState
          icon="trash-outline"
          title={i18n.t("native.trash.emptyTitle")}
          subtitle={i18n.t("native.trash.emptyHint")}
        />
      ) : (
        <FlatList
          data={notes}
          keyExtractor={(item) => item.id}
          renderItem={renderNote}
          ListHeaderComponent={
            swipeHint.visible ? <SwipeHint list="trash" onDismiss={swipeHint.dismiss} /> : null
          }
          contentContainerStyle={listContentStyle}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={colors.primary[600]}
              colors={[colors.primary[600]]}
            />
          }
        />
      )}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: semantic.bgSubtle,
    },
    list: {
      paddingVertical: spacing.sm,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: spacing.lg,
      paddingHorizontal: spacing.lg,
      backgroundColor: semantic.bg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: semantic.border,
    },
    rowPressed: {
      backgroundColor: semantic.bgMuted,
    },
    rowIcon: {
      marginRight: spacing.md,
    },
    rowContent: {
      flex: 1,
    },
    rowText: {
      fontSize: fontSizes.xl,
      color: semantic.fg,
    },
    rowDate: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      marginTop: 2,
    },
  });
