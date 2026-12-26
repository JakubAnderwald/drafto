import { StyleSheet, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useTranslation } from "@/hooks/use-translation";
import { useTheme } from "@/providers/theme-provider";
import { spacing } from "@/theme/tokens";

/**
 * Shown for a link that matches no screen. Without this file, Expo Router shows a developer screen
 * of its own, in English only.
 */
export default function NotFoundScreen() {
  const { t } = useTranslation();
  const { semantic } = useTheme();
  const router = useRouter();
  const { bottom: bottomInset } = useSafeAreaInsets();

  return (
    <View style={[styles.container, { backgroundColor: semantic.bgSubtle }]}>
      <EmptyState
        icon="help-circle-outline"
        title={t("native.notFound.title")}
        subtitle={t("native.notFound.hint")}
      />
      <Button
        testID="not-found-home"
        title={t("nav.backToNotebooks")}
        // Goes back to the tabs when they are open below this screen; after a cold start on the
        // link there is nothing below, and the tabs take this screen's place.
        onPress={() => router.dismissTo("/(tabs)")}
        // Android's navigation buttons lie over the screen.
        style={[styles.button, { marginBottom: spacing["3xl"] + bottomInset }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  button: {
    alignSelf: "center",
  },
});
