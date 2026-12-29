import { View, Text, StyleSheet, type LayoutChangeEvent } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { OfflineBannerVariant } from "@drafto/shared";

import { useTranslation } from "@/hooks/use-translation";
import { colors, fontSizes, spacing } from "@/theme/tokens";

interface OfflineBannerProps {
  variant: OfflineBannerVariant;
  /**
   * The status-bar inset to pad by when the banner is the topmost thing on
   * screen (a screen without a header). 0, the default, below a header.
   */
  topInset?: number;
  onLayout?: (event: LayoutChangeEvent) => void;
}

/**
 * The offline / back-online strip. It is part of the layout, not an overlay:
 * whatever comes after it is pushed down, so it can never cover a header's
 * Back button or take its taps (PrimeTestLab report 10668, M-03).
 * OfflineScreenLayout decides where it goes.
 *
 * It never sets the status bar itself: with one StatusBar per banner, whichever
 * mounted last won, so a banner's style outlived its screen or lost to the root
 * one. SystemBars alone picks the status bar's style, and gives it light content
 * while a banner covers it (see `useOfflineBannerCoversStatusBar`).
 */
export function OfflineBanner({ variant, topInset = 0, onLayout }: OfflineBannerProps) {
  const { t } = useTranslation();
  const reconnected = variant === "reconnected";

  return (
    <View
      testID="offline-banner"
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      onLayout={onLayout}
      style={[
        styles.container,
        reconnected ? styles.reconnected : styles.offline,
        { paddingTop: topInset + spacing.xs },
      ]}
    >
      <View style={styles.content}>
        <Ionicons
          name={reconnected ? "wifi" : "cloud-offline-outline"}
          size={16}
          color={colors.white}
        />
        <Text style={styles.text}>
          {t(reconnected ? "native.banner.reconnected" : "native.banner.offline")}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingBottom: spacing.xs,
  },
  offline: {
    backgroundColor: colors.error,
  },
  reconnected: {
    backgroundColor: colors.success,
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  text: {
    color: colors.white,
    fontSize: fontSizes.md,
    fontWeight: "600",
  },
});
