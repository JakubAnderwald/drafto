import { useState, useMemo, useCallback } from "react";
import { Text, View, FlatList, TextInput, Pressable, StyleSheet } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { displayNoteTitle } from "@drafto/shared";

import { useTranslation } from "@/hooks/use-translation";
import { useTheme } from "@/providers/theme-provider";
import { useSearch } from "@/hooks/use-search";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { ReadableColumn } from "@/components/layout/readable-column";
import { ListSkeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { colors, fontSizes, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { Note } from "@/db";

export default function SearchScreen() {
  const [query, setQuery] = useState("");
  const { results, loading } = useSearch(query);
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const router = useRouter();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // A stack screen on Android and a sheet on iOS, both without a tab bar: pad
  // the last result clear of the navigation bar or home indicator.
  const { bottom: bottomInset } = useSafeAreaInsets();
  // A centred column on a wide window (iPad, iPhone Duo unfolded; ADR-0119).
  const { columnStyle } = useReadableLayout();
  const listContentStyle = useMemo(
    () => [styles.list, { paddingBottom: spacing.sm + bottomInset }, columnStyle],
    [styles.list, bottomInset, columnStyle],
  );

  const renderResult = useCallback(
    ({ item }: { item: Note }) => (
      <Pressable testID="search-result" onPress={() => router.push(`/notes/${item.id}`)}>
        <View style={styles.row}>
          <Ionicons
            name="document-text-outline"
            size={20}
            color={semantic.fgSubtle}
            style={styles.rowIcon}
          />
          <View style={styles.rowContent}>
            <Text style={styles.rowTitle} numberOfLines={1}>
              {displayNoteTitle(item.title, i18n)}
            </Text>
            {item.isTrashed ? <Text style={styles.trashBadge}>{i18n.t("trash.title")}</Text> : null}
          </View>
        </View>
      </Pressable>
    ),
    [router, styles, semantic.fgSubtle, i18n],
  );

  const trimmedQuery = query.trim();

  return (
    <View style={styles.container}>
      <View style={styles.searchBar}>
        <ReadableColumn>
          <TextInput
            style={styles.searchInput}
            placeholder={t("search.placeholder")}
            placeholderTextColor={semantic.fgSubtle}
            value={query}
            onChangeText={setQuery}
            autoFocus
            returnKeyType="search"
          />
        </ReadableColumn>
      </View>
      {loading && trimmedQuery ? (
        <ListSkeleton variant="note" />
      ) : results.length === 0 && trimmedQuery ? (
        <EmptyState
          icon="search-outline"
          title={t("search.noResults")}
          subtitle={t("native.searchHint")}
        />
      ) : (
        <FlatList
          data={results}
          keyExtractor={(item) => item.id}
          renderItem={renderResult}
          contentContainerStyle={listContentStyle}
          // The search field keeps the keyboard up; without this the first tap
          // on a result only dismissed it, and opening the note took a second.
          keyboardShouldPersistTaps="handled"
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
    searchBar: {
      backgroundColor: semantic.bg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: semantic.border,
    },
    searchInput: {
      fontSize: fontSizes.xl,
      color: semantic.fg,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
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
    rowIcon: {
      marginRight: spacing.md,
    },
    rowContent: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
    },
    rowTitle: {
      fontSize: fontSizes.xl,
      color: semantic.fg,
      flex: 1,
    },
    trashBadge: {
      fontSize: fontSizes.xs,
      color: colors.error,
      fontWeight: "600",
      marginLeft: spacing.sm,
    },
  });
