import { useEffect, useMemo, useRef } from "react";
import { View, Text, StyleSheet } from "react-native";
import {
  formatContentUsage,
  formatStorageUsage,
  storageUsageRatio,
  storageUsageTone,
} from "@drafto/shared";
import type { StorageUsage, StorageUsageTone } from "@drafto/shared";

import { useContentUsage, useStorageUsage } from "@/hooks/use-storage-usage";
import { useTranslation } from "@/hooks/use-translation";
import { useDatabase } from "@/providers/database-provider";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontFamily, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

const FILL_COLORS: Record<StorageUsageTone, string> = {
  default: colors.primary[600],
  warning: colors.warning,
  danger: colors.error,
};

type Styles = ReturnType<typeof createStyles>;

/**
 * "Notes: 1.2 MB of 25 MB used" (ADR 0090), red at the quota like the storage line.
 * Nothing until a reading arrives, or when none can be made.
 */
function ContentUsageLine({ usage, styles }: { usage: StorageUsage | null; styles: Styles }) {
  const i18n = useTranslation();
  if (!usage) return null;
  const tone = storageUsageTone(usage);
  return (
    <Text testID="content-usage" style={[styles.label, tone === "danger" && styles.labelDanger]}>
      {formatContentUsage(usage.usedBytes, usage.quotaBytes, i18n)}
    </Text>
  );
}

/**
 * The sidebar footer's storage line (issue #794): "Storage: 12.4 MB of 50 MB used" and a
 * thin bar, which turns warning above 90% and danger at the quota. No bar when the quota
 * is unlimited; nothing at all until a reading arrives, or when none can be made. The note
 * content line (ADR 0090) sits below it.
 */
export function StorageUsageMeter() {
  const { usage, refresh } = useStorageUsage();
  const { usage: contentUsage, refresh: refreshContent } = useContentUsage();
  const { isSyncing } = useDatabase();
  const i18n = useTranslation();
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  // Uploads, edits and deletions reach the server during a sync, so re-read once one finishes.
  const wasSyncingRef = useRef(isSyncing);
  useEffect(() => {
    if (wasSyncingRef.current && !isSyncing) {
      void refresh();
      void refreshContent();
    }
    wasSyncingRef.current = isSyncing;
  }, [isSyncing, refresh, refreshContent]);

  if (!usage) {
    return contentUsage ? (
      <View testID="storage-usage" style={styles.container}>
        <ContentUsageLine usage={contentUsage} styles={styles} />
      </View>
    ) : null;
  }

  const label = formatStorageUsage(usage.usedBytes, usage.quotaBytes, i18n);
  const ratio = storageUsageRatio(usage);
  const tone = storageUsageTone(usage);
  const filled = ratio === null ? 0 : Math.min(Math.max(ratio, 0), 1);

  return (
    <View testID="storage-usage" style={styles.container}>
      <Text style={[styles.label, tone === "danger" && styles.labelDanger]}>{label}</Text>
      {ratio !== null ? (
        <View
          testID="storage-usage-bar"
          style={styles.track}
          accessibilityRole="progressbar"
          accessibilityLabel={label}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(filled * 100) }}
        >
          <View
            testID="storage-usage-fill"
            style={[styles.fill, { width: `${filled * 100}%`, backgroundColor: FILL_COLORS[tone] }]}
          />
        </View>
      ) : null}
      <ContentUsageLine usage={contentUsage} styles={styles} />
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
      gap: spacing.xs,
    },
    label: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      fontFamily: fontFamily.sans,
    },
    labelDanger: {
      color: semantic.errorText,
    },
    track: {
      height: spacing.xs,
      borderRadius: radii.full,
      backgroundColor: semantic.bgMuted,
      overflow: "hidden",
    },
    fill: {
      height: "100%",
      borderRadius: radii.full,
    },
  });
