import { useEffect, useMemo, useState } from "react";
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import { Ionicons } from "@expo/vector-icons";

import { dateLocale } from "@drafto/shared";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

import { useTranslation } from "@/hooks/use-translation";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

function formatLastSynced(date: Date | null, i18n: NativeTranslator): string {
  if (!date) return i18n.t("native.sync.never");

  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);

  if (diffSec < 10) return i18n.t("native.sync.justNow");
  if (diffSec < 60) return i18n.t("native.sync.secondsAgo", { count: diffSec });

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return i18n.t("time.minutesAgo", { count: diffMin });

  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return i18n.t("time.hoursAgo", { count: diffHour });

  return date.toLocaleDateString(dateLocale(i18n.locale));
}

/** How often "Last synced: …" is recomputed while the status is on screen. */
export const LAST_SYNCED_TICK_MS = 10_000;

/** Re-renders the caller every `intervalMs`, so relative times keep ticking. */
function useTick(intervalMs: number): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((tick) => tick + 1), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
}

export function SyncStatus() {
  const {
    sync,
    isSyncing,
    lastSyncedAt,
    lastSyncError,
    isContentFull,
    pendingChangesCount,
    hasPendingChanges,
  } = useDatabase();
  const { isConnected } = useNetworkStatus();
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  useTick(LAST_SYNCED_TICK_MS);

  const hasSyncError = lastSyncError !== null;

  const statusIcon = isSyncing
    ? null
    : !isConnected
      ? "cloud-offline-outline"
      : hasSyncError
        ? "alert-circle-outline"
        : hasPendingChanges
          ? "cloud-upload-outline"
          : "cloud-done-outline";

  const statusColor =
    !isConnected || hasSyncError
      ? colors.error
      : hasPendingChanges
        ? colors.warning
        : colors.success;

  const statusText = isSyncing
    ? t("native.sync.syncing")
    : !isConnected
      ? t("native.sync.offline")
      : hasSyncError
        ? isContentFull
          ? t("native.sync.notesFull")
          : t("native.sync.failed")
        : hasPendingChanges
          ? t("native.sync.pending", { count: pendingChangesCount })
          : t("native.sync.done");

  return (
    <Pressable
      style={styles.container}
      onPress={() => {
        if (isConnected && !isSyncing) {
          sync();
        }
      }}
      accessibilityRole="button"
      // The label replaces the row's text for VoiceOver, so it has to carry the
      // state itself (as desktop's hint does); "Sync status" alone hid it.
      accessibilityLabel={t("native.sync.statusLabel", { status: statusText })}
      accessibilityHint={isConnected && !isSyncing ? t("native.sync.hint") : undefined}
    >
      <View style={[styles.indicator, { backgroundColor: statusColor }]}>
        {isSyncing ? (
          <ActivityIndicator size="small" color={semantic.onPrimary} />
        ) : (
          statusIcon && (
            <Ionicons
              name={statusIcon as keyof typeof Ionicons.glyphMap}
              size={20}
              color={semantic.onPrimary}
            />
          )
        )}
      </View>
      <View style={styles.details}>
        <Text style={styles.statusText}>{statusText}</Text>
        <Text style={styles.lastSynced}>
          {t("native.sync.last", { time: formatLastSynced(lastSyncedAt, i18n) })}
        </Text>
      </View>
      {isConnected && !isSyncing && (
        <Ionicons name="refresh-outline" size={18} color={semantic.fgSubtle} />
      )}
    </Pressable>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flexDirection: "row",
      alignItems: "center",
      padding: spacing.lg,
      backgroundColor: semantic.bg,
      borderRadius: radii.lg,
      gap: spacing.md,
    },
    indicator: {
      width: 40,
      height: 40,
      borderRadius: radii.full,
      alignItems: "center",
      justifyContent: "center",
    },
    details: {
      flex: 1,
      gap: 2,
    },
    statusText: {
      fontSize: fontSizes.lg,
      fontWeight: "600",
      color: semantic.fg,
    },
    lastSynced: {
      fontSize: fontSizes.md,
      color: semantic.fgMuted,
    },
  });
