import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";

import type { PlainNativeMessageKey } from "@drafto/shared/i18n/native";

import { useTranslation } from "@/hooks/use-translation";
import { Card } from "@/components/ui/card";
import { useTheme } from "@/providers/theme-provider";
import { fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import type { SwipeHintList } from "@/lib/swipe-hint-store";

const HINT_KEYS = {
  notes: "native.notes.swipeHint",
  notebooks: "native.notebooks.swipeHint",
  trash: "native.trash.swipeHint",
} as const satisfies Record<SwipeHintList, PlainNativeMessageKey>;

interface SwipeHintProps {
  /** The list whose rows it explains. */
  list: SwipeHintList;
  onDismiss: () => void;
}

/** A dismissible list-header tip that says the rows below hide actions behind a swipe. */
export function SwipeHint({ list, onDismiss }: SwipeHintProps) {
  const { semantic } = useTheme();
  const { t } = useTranslation();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  return (
    <Card testID="swipe-hint" padding={spacing.md} style={styles.card}>
      <View style={styles.content} accessibilityLiveRegion="polite">
        <Ionicons
          name="swap-horizontal-outline"
          size={20}
          color={semantic.fgMuted}
          style={styles.icon}
          accessibilityElementsHidden
          importantForAccessibility="no"
        />
        <Text style={styles.text}>{t(HINT_KEYS[list])}</Text>
        <Pressable
          testID="swipe-hint-dismiss"
          accessibilityRole="button"
          accessibilityLabel={t("native.dismissHint")}
          hitSlop={spacing.sm}
          onPress={onDismiss}
          style={styles.dismiss}
        >
          <Ionicons name="close" size={18} color={semantic.fgMuted} />
        </Pressable>
      </View>
    </Card>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    card: {
      backgroundColor: semantic.bgMuted,
      borderRadius: radii.md,
      marginHorizontal: spacing.lg,
      marginTop: spacing.sm,
      marginBottom: spacing.md,
    },
    content: {
      flexDirection: "row",
      alignItems: "center",
    },
    icon: {
      marginRight: spacing.md,
    },
    text: {
      flex: 1,
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
    },
    dismiss: {
      marginLeft: spacing.sm,
      padding: spacing.xs,
    },
  });
