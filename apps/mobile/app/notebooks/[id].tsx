import { useState, useMemo, useCallback } from "react";
import {
  Text,
  View,
  FlatList,
  Pressable,
  TextInput,
  Alert,
  Keyboard,
  RefreshControl,
  StyleSheet,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";

import {
  DEFAULT_NOTE_TITLE,
  dateLocale,
  displayNoteTitle,
  toStoredTitle,
  toTitleInputValue,
} from "@drafto/shared";

import { errorText } from "@/lib/user-message";
import { useTranslation } from "@/hooks/use-translation";
import { useAuth } from "@/providers/auth-provider";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNotes } from "@/hooks/use-notes";
import { useNotebookName } from "@/hooks/use-notebook-name";
import { useHaptics } from "@/hooks/use-haptics";
import { usePullToRefresh } from "@/hooks/use-pull-to-refresh";
import { useSwipeHint } from "@/hooks/use-swipe-hint";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { generateId } from "@/lib/generate-id";
import { ReadableColumn } from "@/components/layout/readable-column";
import { SwipeableRow } from "@/components/swipeable-row";
import { SwipeHint } from "@/components/swipe-hint";
import { ListSkeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { Fab, useFabLayout } from "@/components/ui/fab";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Note } from "@/db";
import type { SwipeAction } from "@/components/swipeable-row";

export default function NotesListScreen() {
  const { id: notebookId } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const { database, sync } = useDatabase();
  const { refreshing, onRefresh } = usePullToRefresh(sync);
  const router = useRouter();
  const { notes, loading } = useNotes(notebookId);
  const notebookName = useNotebookName(notebookId);
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const haptics = useHaptics();
  const swipeHint = useSwipeHint("notes", notes[0]?.id);
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // The FAB hides while the create bar is open; the list then drops back to
  // its resting padding. useFabLayout adds the system-bar inset only off the
  // tab navigator, whose tab bar already takes it.
  const { listPaddingBottom } = useFabLayout(!creating);
  // A centred column on a wide window (iPad, iPhone Duo unfolded; ADR-0119).
  const { columnStyle } = useReadableLayout();
  const listContentStyle = useMemo(
    () => [styles.list, { paddingBottom: listPaddingBottom }, columnStyle],
    [styles.list, listPaddingBottom, columnStyle],
  );

  const handleCreate = async () => {
    const trimmed = newTitle.trim();
    if (!user || !notebookId || submitting) return;

    try {
      setSubmitting(true);
      const id = generateId();
      await database.write(async () => {
        await database.get<Note>("notes").create((record) => {
          record._raw.id = id;
          record.remoteId = id;
          record.notebookId = notebookId;
          record.userId = user.id;
          record.title = trimmed || DEFAULT_NOTE_TITLE;
          record.isTrashed = false;
        });
      });
      haptics.success();
      Keyboard.dismiss();
      setNewTitle("");
      setCreating(false);
      sync();
    } catch (err) {
      Alert.alert(i18n.t("native.error"), errorText(err, "native.notes.createFailed", i18n));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRename = async (id: string) => {
    if (submitting) return;
    const title = toStoredTitle(editTitle.trim());

    try {
      setSubmitting(true);
      const note = await database.get<Note>("notes").find(id);
      await database.write(async () => {
        // An update without a change would still move the note up the list and sync it.
        if (note.title === title) return;
        await note.update((record) => {
          record.title = title;
        });
      });
      // The list keeps taps while the keyboard is up, so the keyboard is put away here.
      Keyboard.dismiss();
      setEditingId(null);
      setEditTitle("");
      sync();
    } catch (err) {
      Alert.alert(i18n.t("native.error"), errorText(err, "native.notes.renameFailed", i18n));
    } finally {
      setSubmitting(false);
    }
  };

  const handleTrash = useCallback(
    (id: string, title: string) => {
      Alert.alert(
        i18n.t("native.notes.trashTitle"),
        i18n.t("native.notes.trashMessage", { title: displayNoteTitle(title, i18n) }),
        [
          { text: i18n.t("common.cancel"), style: "cancel" },
          {
            text: i18n.t("native.notes.trashConfirm"),
            style: "destructive",
            onPress: async () => {
              try {
                const note = await database.get<Note>("notes").find(id);
                await database.write(async () => {
                  await note.update((record) => {
                    record.isTrashed = true;
                    record.trashedAt = new Date();
                  });
                });
                sync();
              } catch (err) {
                Alert.alert(
                  i18n.t("native.error"),
                  errorText(err, "native.notes.trashFailed", i18n),
                );
              }
            },
          },
        ],
      );
    },
    [database, sync, i18n],
  );

  const startEditing = (note: Note) => {
    haptics.medium();
    setEditingId(note.id);
    setEditTitle(toTitleInputValue(note.title));
  };

  const renderNote = ({ item }: { item: Note }) => {
    if (editingId === item.id) {
      return (
        <View style={styles.row}>
          <TextInput
            style={[styles.input, styles.editInput]}
            defaultValue={editTitle}
            placeholder={t("notes.untitled")}
            placeholderTextColor={semantic.fgSubtle}
            onChangeText={setEditTitle}
            autoFocus
            autoCorrect={false}
            autoComplete="off"
            onSubmitEditing={() => handleRename(item.id)}
            returnKeyType="done"
          />
          <Pressable
            testID="checkmark"
            onPress={() => handleRename(item.id)}
            style={styles.iconButton}
          >
            <Ionicons name="checkmark" size={22} color={colors.primary[600]} />
          </Pressable>
          <Pressable
            testID="close"
            onPress={() => {
              Keyboard.dismiss();
              setEditingId(null);
              setEditTitle("");
            }}
            style={styles.iconButton}
          >
            <Ionicons name="close" size={22} color={semantic.fgMuted} />
          </Pressable>
        </View>
      );
    }

    const rightActions: SwipeAction[] = [
      {
        icon: "trash-outline",
        label: t("native.notes.trashAction"),
        color: colors.white,
        backgroundColor: colors.error,
        onPress: () => handleTrash(item.id, item.title),
      },
    ];

    return (
      <SwipeableRow
        rightActions={rightActions}
        peek={item.id === swipeHint.peekRowId}
        onPeekEnd={swipeHint.endPeek}
        onOpen={swipeHint.dismiss}
      >
        {(accessibility) => (
          <Pressable
            {...accessibility}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={() => {
              // A rename may still have the keyboard up; it shouldn't follow into the note.
              Keyboard.dismiss();
              router.push(`/notes/${item.id}`);
            }}
            onLongPress={() => startEditing(item)}
          >
            <Ionicons
              name="document-text-outline"
              size={20}
              color={colors.primary[600]}
              style={styles.rowIcon}
            />
            <View style={styles.rowContent}>
              <Text style={styles.rowText} numberOfLines={1}>
                {displayNoteTitle(item.title, i18n)}
              </Text>
              <Text style={styles.rowDate} numberOfLines={1}>
                {item.updatedAt.toLocaleDateString(dateLocale(i18n.locale))}
              </Text>
            </View>
          </Pressable>
        )}
      </SwipeableRow>
    );
  };

  // Rendered in every branch, so the title is set while the list is still loading.
  // Memoised so list re-renders (every sync) don't re-apply unchanged options.
  const headerOptions = useMemo(() => ({ title: notebookName ?? "" }), [notebookName]);
  const header = <Stack.Screen options={headerOptions} />;

  if (loading) {
    return (
      <>
        {header}
        <ListSkeleton variant="note" />
      </>
    );
  }

  return (
    <View style={styles.container} testID="notes-list-screen">
      {header}
      {creating && (
        <View style={styles.createBar}>
          <ReadableColumn style={styles.createRow}>
            <TextInput
              style={[styles.input, styles.createInput]}
              placeholder={t("native.notes.titlePlaceholder")}
              placeholderTextColor={semantic.fgSubtle}
              value={newTitle}
              onChangeText={setNewTitle}
              autoFocus
              autoCorrect={false}
              autoComplete="off"
              onSubmitEditing={handleCreate}
              returnKeyType="done"
            />
            <Pressable testID="checkmark" onPress={handleCreate} style={styles.iconButton}>
              <Ionicons name="checkmark" size={22} color={colors.primary[600]} />
            </Pressable>
            <Pressable
              testID="close"
              onPress={() => {
                setCreating(false);
                setNewTitle("");
              }}
              style={styles.iconButton}
            >
              <Ionicons name="close" size={22} color={semantic.fgMuted} />
            </Pressable>
          </ReadableColumn>
        </View>
      )}

      {notes.length === 0 && !creating ? (
        <EmptyState
          icon="document-text-outline"
          title={t("native.notes.emptyTitle")}
          subtitle={t("native.createHint")}
        />
      ) : (
        <FlatList
          data={notes}
          keyExtractor={(item) => item.id}
          renderItem={renderNote}
          // The rename row's ✓ and ✗ sit inside the list. Without this the first tap
          // on them only closes the keyboard and a second one saves (PrimeTestLab
          // 11035). A tap on empty space still closes the keyboard.
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            swipeHint.visible && notes.length > 0 ? (
              <SwipeHint list="notes" onDismiss={swipeHint.dismiss} />
            ) : null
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

      {!creating && (
        <Fab
          testID="add"
          accessibilityLabel={t("notes.new")}
          onPress={() => {
            haptics.light();
            setCreating(true);
          }}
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
    iconButton: {
      padding: spacing.sm,
    },
    input: {
      borderWidth: 1,
      borderColor: semantic.borderStrong,
      borderRadius: radii.md,
      padding: spacing.md,
      fontSize: fontSizes.xl,
      backgroundColor: semantic.bg,
      color: semantic.fg,
    },
    createBar: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      backgroundColor: semantic.bg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: semantic.border,
    },
    createRow: {
      flexDirection: "row",
      alignItems: "center",
    },
    createInput: {
      flex: 1,
      marginRight: spacing.sm,
    },
    editInput: {
      flex: 1,
      marginRight: spacing.sm,
    },
  });
