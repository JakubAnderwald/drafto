import { useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/providers/theme-provider";
import { fontFamily, fontSizes, radii, spacing, type SemanticColors } from "@/theme/tokens";

interface AppMenuItemProps {
  label: string;
  testID: string;
  onPress: () => void;
  accessibilityLabel?: string;
  variant?: "default" | "danger";
  disabled?: boolean;
  /** Shown before the label. */
  icon?: ReactNode;
  /** For one of several choices: whether it is the current one, which gets a checkmark. */
  selected?: boolean;
}

/** One row of the sidebar's app menu. */
export function AppMenuItem({
  label,
  testID,
  onPress,
  accessibilityLabel = label,
  variant = "default",
  disabled = false,
  icon,
  selected,
}: AppMenuItemProps) {
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const [hovered, setHovered] = useState(false);
  const isDanger = variant === "danger";
  const highlighted = hovered && !disabled;

  return (
    <Pressable
      testID={testID}
      style={[styles.item, highlighted && (isDanger ? styles.itemHoverDanger : styles.itemHover)]}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      disabled={disabled}
      accessibilityRole="menuitem"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={selected === undefined ? { disabled } : { disabled, selected }}
    >
      {icon ? <View style={styles.icon}>{icon}</View> : null}
      <Text
        style={[styles.itemText, isDanger && styles.itemTextDanger, disabled && styles.disabled]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {selected ? <Text style={styles.checkmark}>✓</Text> : null}
    </Pressable>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    item: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingVertical: 6,
      paddingHorizontal: spacing.sm,
      marginHorizontal: spacing.xs,
      borderRadius: radii.sm,
    },
    itemHover: {
      backgroundColor: semantic.bgMuted,
    },
    itemHoverDanger: {
      backgroundColor: semantic.errorBg,
    },
    icon: {
      width: 18,
      alignItems: "center",
    },
    itemText: {
      flex: 1,
      fontSize: fontSizes.base,
      color: semantic.fg,
      fontFamily: fontFamily.sans,
    },
    itemTextDanger: {
      color: semantic.errorText,
    },
    disabled: {
      opacity: 0.5,
    },
    checkmark: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
      fontFamily: fontFamily.sans,
    },
  });
