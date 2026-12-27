import { useMemo, type ReactElement } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";

import { useHaptics } from "@/hooks/use-haptics";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

export interface OptionTile<Value extends string> {
  value: Value;
  label: string;
  /** An Ionicons name, or a 20 px high element of its own, such as a flag. */
  icon: keyof typeof Ionicons.glyphMap | ReactElement;
  accessibilityLabel: string;
}

interface OptionTilesProps<Value extends string> {
  options: readonly OptionTile<Value>[];
  selected: Value;
  onSelect: (value: Value) => void;
  /** Each tile's test ID is this and its value, e.g. `theme-option-dark`. */
  testIDPrefix: string;
}

/** A row of equal tiles of which one is picked, e.g. the theme in Settings. */
export function OptionTiles<Value extends string>({
  options,
  selected,
  onSelect,
  testIDPrefix,
}: OptionTilesProps<Value>) {
  const { semantic } = useTheme();
  const haptics = useHaptics();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  return (
    <View style={styles.row}>
      {options.map(({ value, label, icon, accessibilityLabel }) => {
        const isSelected = value === selected;
        return (
          <Pressable
            key={value}
            style={[styles.tile, isSelected && styles.tileActive]}
            onPress={() => {
              haptics.selection();
              onSelect(value);
            }}
            accessibilityRole="radio"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={accessibilityLabel}
            testID={`${testIDPrefix}-${value}`}
          >
            <View style={styles.icon}>
              {typeof icon === "string" ? (
                <Ionicons
                  name={icon}
                  size={20}
                  color={isSelected ? colors.primary[600] : semantic.fgMuted}
                />
              ) : (
                icon
              )}
            </View>
            <Text style={[styles.label, isSelected && styles.labelActive]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    row: {
      flexDirection: "row",
      gap: spacing.sm,
    },
    tile: {
      flex: 1,
      alignItems: "center",
      gap: spacing.sm,
      paddingVertical: spacing.lg,
      backgroundColor: semantic.bg,
      borderRadius: radii.lg,
      borderWidth: 2,
      borderColor: "transparent",
    },
    tileActive: {
      borderColor: colors.primary[600],
      backgroundColor: semantic.bgSubtle,
    },
    // One height for every kind of icon, so the labels of a row line up.
    icon: {
      height: 24,
      justifyContent: "center",
    },
    label: {
      fontSize: fontSizes.md,
      fontWeight: "500",
      textAlign: "center",
      color: semantic.fgMuted,
    },
    labelActive: {
      color: colors.primary[600],
      fontWeight: "600",
    },
  });
