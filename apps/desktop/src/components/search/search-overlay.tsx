import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  ScrollView,
} from "react-native";
import { dateLocale, displayNoteTitle } from "@drafto/shared";
import { userMessageText } from "@drafto/shared/i18n/user-message";

import { useSearch } from "@/hooks/use-search";
import { useTranslation } from "@/hooks/use-translation";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

interface SearchOverlayProps {
  visible: boolean;
  onClose: () => void;
  onSelectNote: (noteId: string) => void;
}

export function SearchOverlay({ visible, onClose, onSelectNote }: SearchOverlayProps) {
  const [query, setQuery] = useState("");
  const { results, loading, error } = useSearch(query);
  const i18n = useTranslation();
  const { t, locale } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const inputRef = useRef<TextInput>(null);

  useEffect(() => {
    if (visible) {
      setQuery("");
      // Focus input after modal opens
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [visible]);

  const handleSelect = useCallback(
    (noteId: string) => {
      onSelectNote(noteId);
      onClose();
    },
    [onSelectNote, onClose],
  );

  if (!visible) return null;

  return (
    <View style={styles.backdrop}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
      <View style={styles.container}>
        <View style={styles.searchRow}>
          <Text style={styles.searchIcon}>⌘K</Text>
          <TextInput
            ref={inputRef}
            style={styles.input}
            value={query}
            onChangeText={setQuery}
            placeholder={t("native.mac.searchPlaceholder")}
            placeholderTextColor={semantic.fgSubtle}
            // AppKit turns Escape into cancelOperation:, which a single-line macOS field
            // reports as an "Escape" onKeyPress, never as onKeyDown.
            onKeyPress={(e) => {
              if (e.nativeEvent.key === "Escape") {
                onClose();
              }
            }}
          />
          {loading && <ActivityIndicator size="small" color={colors.primary[600]} />}
        </View>

        {query.trim() !== "" && (
          <ScrollView style={styles.results}>
            {error ? (
              <Text style={styles.noResults}>
                {userMessageText({ key: "search.failed", detail: error }, i18n)}
              </Text>
            ) : results.length === 0 && !loading ? (
              <Text style={styles.noResults}>{t("native.mac.searchNoResults")}</Text>
            ) : (
              results.map((note) => (
                <Pressable
                  key={note.id}
                  style={({ pressed }) => [styles.resultItem, pressed && styles.resultItemPressed]}
                  onPress={() => handleSelect(note.id)}
                >
                  <Text style={styles.resultTitle} numberOfLines={1}>
                    {displayNoteTitle(note.title, i18n)}
                  </Text>
                  <Text style={styles.resultDate}>
                    {note.updatedAt.toLocaleDateString(dateLocale(locale))}
                  </Text>
                </Pressable>
              ))
            )}
          </ScrollView>
        )}
      </View>
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    backdrop: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: "rgba(0, 0, 0, 0.3)",
      alignItems: "center",
      // Absolute layout positioning — overlay offset from viewport top
      paddingTop: 80,
      zIndex: 1000,
    },
    container: {
      width: 480,
      maxHeight: 400,
      backgroundColor: semantic.bg,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: semantic.borderStrong,
      overflow: "hidden",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.15,
      shadowRadius: 24,
    },
    searchRow: {
      flexDirection: "row",
      alignItems: "center",
      padding: spacing.md,
      borderBottomWidth: 1,
      borderBottomColor: semantic.border,
      gap: spacing.sm,
    },
    searchIcon: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      backgroundColor: semantic.bgMuted,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing["2xs"],
      borderRadius: radii.sm,
      overflow: "hidden",
      fontWeight: "600",
    },
    input: {
      flex: 1,
      fontSize: fontSizes.base,
      color: semantic.fg,
    },
    results: {
      maxHeight: 320,
    },
    noResults: {
      padding: spacing.lg,
      fontSize: fontSizes.md,
      color: semantic.fgMuted,
      textAlign: "center",
    },
    resultItem: {
      padding: spacing.md,
      paddingHorizontal: spacing.lg,
      borderBottomWidth: 1,
      borderBottomColor: semantic.border,
    },
    resultItemPressed: {
      backgroundColor: semantic.bgMuted,
    },
    resultTitle: {
      fontSize: fontSizes.base,
      fontWeight: "500",
      color: semantic.fg,
    },
    resultDate: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      marginTop: spacing["2xs"],
    },
  });
