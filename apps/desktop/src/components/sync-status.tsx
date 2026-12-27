import { useEffect, useMemo, useState } from "react";
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import { dateLocale } from "@drafto/shared";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useTranslation } from "@/hooks/use-translation";
import { colors, fontSizes, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

function formatLastSynced(date: Date | null, { t, locale }: NativeTranslator): string {
  if (!date) return t("native.mac.syncNever");

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 10) return t("native.sync.justNow");
  if (diffSec < 60) return t("native.sync.secondsAgo", { count: diffSec });

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("time.minutesAgo", { count: diffMin });

  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("time.hoursAgo", { count: diffHour });

  return date.toLocaleDateString(dateLocale(locale));
}

/** How often the last-synced time is recomputed while the status is on screen. */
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
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  useTick(LAST_SYNCED_TICK_MS);

  const hasSyncError = lastSyncError !== null;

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
          ? t("native.mac.syncPending", { count: pendingChangesCount })
          : t("native.mac.syncDone");

  return (
    <Pressable
      style={styles.container}
      onPress={() => {
        if (isConnected && !isSyncing) {
          sync();
        }
      }}
      accessibilityRole="button"
      accessibilityLabel={t("native.mac.syncStatus")}
      accessibilityHint={statusText}
    >
      <View style={styles.row}>
        {isSyncing ? (
          <ActivityIndicator size="small" color={statusColor} />
        ) : (
          <View style={[styles.dot, { backgroundColor: statusColor }]} />
        )}
        <Text style={styles.statusText}>{statusText}</Text>
      </View>
      <Text style={styles.lastSynced}>{formatLastSynced(lastSyncedAt, i18n)}</Text>
    </Pressable>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      padding: spacing.md,
      gap: spacing["2xs"],
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
    },
    dot: {
      // Geometric circle: borderRadius is exactly half of width/height
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    statusText: {
      fontSize: fontSizes.sm,
      fontWeight: "500",
      color: semantic.fgMuted,
    },
    lastSynced: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      marginLeft: spacing.lg,
    },
  });
