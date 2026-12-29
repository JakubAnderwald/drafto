import { Tabs, useRouter } from "expo-router";
import { Platform, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";

import { useTranslation } from "@/hooks/use-translation";
import { useTheme } from "@/providers/theme-provider";
import { offlineScreenLayout } from "@/components/navigation/offline-screen-layout";
import { colors, spacing } from "@/theme/tokens";

export default function TabsLayout() {
  const { semantic } = useTheme();
  const { t } = useTranslation();
  const router = useRouter();
  // What VoiceOver reads for a tab. React Navigation's own label is always English; on Android it
  // sets none, and TalkBack reads the title.
  const tabLabel = (name: string, index: number) =>
    Platform.OS === "ios" ? t("native.tabLabel", { name, index, total: 3 }) : undefined;

  return (
    <Tabs
      // The offline banner hangs below each tab's header, clear of the search button.
      screenLayout={offlineScreenLayout}
      screenOptions={{
        tabBarActiveTintColor: colors.primary[600],
        tabBarInactiveTintColor: semantic.fgSubtle,
        tabBarStyle: {
          backgroundColor: semantic.bg,
          borderTopColor: semantic.border,
        },
        headerStyle: { backgroundColor: semantic.bg },
        headerTintColor: semantic.fg,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t("notebooks.title"),
          tabBarAccessibilityLabel: tabLabel(t("notebooks.title"), 1),
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="book-outline" size={size} color={color} />
          ),
          headerRight: () => (
            <Pressable
              testID="search-button"
              accessibilityLabel={t("native.search")}
              accessibilityRole="button"
              onPress={() => router.push("/search")}
              style={{ marginRight: spacing.lg }}
            >
              <Ionicons name="search-outline" size={22} color={semantic.fg} />
            </Pressable>
          ),
        }}
      />
      <Tabs.Screen
        name="trash"
        options={{
          title: t("trash.title"),
          tabBarAccessibilityLabel: tabLabel(t("trash.title"), 2),
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="trash-outline" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: t("settings.title"),
          tabBarAccessibilityLabel: tabLabel(t("settings.title"), 3),
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="settings-outline" size={size} color={color} />
          ),
        }}
      />
    </Tabs>
  );
}
