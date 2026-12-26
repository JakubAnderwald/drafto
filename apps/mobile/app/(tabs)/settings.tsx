import { useMemo, useState } from "react";
import { Text, StyleSheet, ScrollView, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";

import { AboutSection } from "@/components/about-section";
import { DeleteAccountDialog } from "@/components/delete-account-dialog";
import { LanguageSetting } from "@/components/language-setting";
import { StorageUsage } from "@/components/storage-usage";
import { SyncStatus } from "@/components/sync-status";
import { useAuth } from "@/providers/auth-provider";
import { useTheme } from "@/providers/theme-provider";
import { useHaptics } from "@/hooks/use-haptics";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useSafeSignOut } from "@/hooks/use-safe-sign-out";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { useTranslation } from "@/hooks/use-translation";
import { Button } from "@/components/ui/button";
import { OptionTiles } from "@/components/ui/option-tiles";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

const THEME_OPTIONS = [
  { value: "system", label: "native.settings.themeSystem", icon: "phone-portrait-outline" },
  { value: "light", label: "native.settings.themeLight", icon: "sunny-outline" },
  { value: "dark", label: "native.settings.themeDark", icon: "moon-outline" },
] as const;

export default function SettingsScreen() {
  const { deleteAccount } = useAuth();
  const { signOut, isSigningOut } = useSafeSignOut();
  const { semantic, theme, setTheme } = useTheme();
  const { t } = useTranslation();
  const haptics = useHaptics();
  const { isConnected, isInternetReachable } = useNetworkStatus();
  const [isDeleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // A centred column on a wide window (iPad, iPhone Duo unfolded; ADR-0119).
  const { columnStyle } = useReadableLayout();

  // Deletion runs on the server, so it is unavailable offline. Unknown reachability (`null`)
  // stays enabled; only an explicit `false` counts as offline. It also waits out a sign-out
  // in progress, so the two never wipe the device at the same time.
  const isOnline = isConnected && isInternetReachable !== false;
  const canDeleteAccount = isOnline && !isSigningOut;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={[styles.container, columnStyle]}>
      <Text style={styles.sectionTitle}>{t("native.settings.appearance")}</Text>
      <OptionTiles
        options={THEME_OPTIONS.map(({ value, label, icon }) => ({
          value,
          label: t(label),
          icon,
          accessibilityLabel: t("native.settings.themeLabel", { theme: t(label) }),
        }))}
        selected={theme}
        onSelect={setTheme}
        testIDPrefix="theme-option"
      />

      <Text style={styles.sectionTitle}>{t("settings.language")}</Text>
      <LanguageSetting />

      <Text style={styles.sectionTitle}>{t("native.settings.sync")}</Text>
      <SyncStatus />

      <Text style={styles.sectionTitle}>{t("native.settings.account")}</Text>
      <StorageUsage />
      <Button
        title={t("native.settings.signOut")}
        onPress={signOut}
        loading={isSigningOut}
        variant="danger"
        size="lg"
        fullWidth
        leftIcon={<Ionicons name="log-out-outline" size={20} color={colors.white} />}
        accessibilityLabel={t("common.signOut")}
        testID="sign-out-button"
      />

      <Pressable
        style={({ pressed }) => [
          styles.deleteRow,
          pressed && canDeleteAccount && styles.deleteRowPressed,
          !canDeleteAccount && styles.deleteRowDisabled,
        ]}
        onPress={() => {
          haptics.warning();
          setDeleteDialogVisible(true);
        }}
        disabled={!canDeleteAccount}
        accessibilityRole="button"
        accessibilityLabel={t("account.deleteTitle")}
        accessibilityState={{ disabled: !canDeleteAccount }}
        testID="delete-account-row"
      >
        <Ionicons name="trash-outline" size={20} color={semantic.errorText} />
        <Text style={styles.deleteRowText}>{t("account.deleteTitle")}</Text>
      </Pressable>
      {!isOnline ? (
        <Text style={styles.offlineNote}>{t("native.settings.deleteOffline")}</Text>
      ) : null}

      <Text style={styles.sectionTitle}>{t("settings.about")}</Text>
      <AboutSection />

      <DeleteAccountDialog
        visible={isDeleteDialogVisible}
        onCancel={() => setDeleteDialogVisible(false)}
        onConfirm={deleteAccount}
      />
    </ScrollView>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    scroll: {
      flex: 1,
      backgroundColor: semantic.bgMuted,
    },
    container: {
      padding: spacing.lg,
      gap: spacing.sm,
    },
    sectionTitle: {
      fontSize: fontSizes.md,
      fontWeight: "600",
      color: semantic.fgSubtle,
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginTop: spacing.sm,
      marginBottom: spacing.xs,
      marginLeft: spacing.xs,
    },
    deleteRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.sm,
      minHeight: 48,
      paddingVertical: spacing.lg,
      paddingHorizontal: spacing.xl,
      backgroundColor: semantic.bg,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: semantic.errorBorder,
    },
    deleteRowPressed: {
      backgroundColor: semantic.errorBg,
    },
    deleteRowDisabled: {
      opacity: 0.5,
    },
    deleteRowText: {
      fontSize: fontSizes.lg,
      fontWeight: "600",
      color: semantic.errorText,
    },
    offlineNote: {
      fontSize: fontSizes.md,
      color: semantic.fgMuted,
      marginLeft: spacing.xs,
    },
  });
