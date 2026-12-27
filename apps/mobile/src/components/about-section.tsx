import { useMemo } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { publicPageUrl, type PublicPageId } from "@drafto/shared";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

import { useTranslation } from "@/hooks/use-translation";
import { getAppVersionLabel } from "@/lib/app-version";
import { openExternalUrl } from "@/lib/open-external-url";
import { useTheme } from "@/providers/theme-provider";
import { fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

const ABOUT_LINKS = [
  {
    label: "native.about.privacyPolicy",
    page: "privacy",
    icon: "shield-checkmark-outline",
    testID: "about-privacy",
  },
  {
    label: "common.support",
    page: "support",
    icon: "help-circle-outline",
    testID: "about-support",
  },
] as const;

async function openLink(page: PublicPageId, { t, locale }: NativeTranslator): Promise<void> {
  const url = publicPageUrl(page, locale);
  if (await openExternalUrl(url)) return;
  Alert.alert(t("native.about.openFailedTitle"), t("native.about.openFailedMessage", { url }));
}

/**
 * Settings → About (PrimeTestLab 11035 S-01): the app's version and build, and links to the
 * privacy policy and the support page on drafto.eu.
 */
export function AboutSection() {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const version = getAppVersionLabel() ?? t("native.about.versionUnknown");

  return (
    <View style={styles.card} testID="about-section">
      <View
        style={styles.row}
        accessible
        accessibilityLabel={t("native.about.versionLabel", { version })}
        testID="about-version"
      >
        <Ionicons name="information-circle-outline" size={20} color={semantic.fgMuted} />
        <Text style={styles.label}>{t("native.about.version")}</Text>
        <Text style={styles.value} selectable>
          {version}
        </Text>
      </View>
      {ABOUT_LINKS.map((link) => (
        <Pressable
          key={link.testID}
          style={({ pressed }) => [styles.row, styles.divided, pressed && styles.rowPressed]}
          onPress={() => {
            void openLink(link.page, i18n);
          }}
          accessibilityRole="link"
          accessibilityLabel={t(link.label)}
          accessibilityHint={t("native.about.linkHint")}
          testID={link.testID}
        >
          <Ionicons name={link.icon} size={20} color={semantic.fgMuted} />
          <Text style={styles.label}>{t(link.label)}</Text>
          <Ionicons name="open-outline" size={16} color={semantic.fgSubtle} />
        </Pressable>
      ))}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    card: {
      backgroundColor: semantic.bg,
      borderRadius: radii.lg,
      overflow: "hidden",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.md,
      minHeight: 48,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
    },
    divided: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: semantic.border,
    },
    rowPressed: {
      backgroundColor: semantic.bgSubtle,
    },
    label: {
      flex: 1,
      fontSize: fontSizes.lg,
      color: semantic.fg,
    },
    value: {
      fontSize: fontSizes.md,
      color: semantic.fgMuted,
    },
  });
