import { useEffect } from "react";
import { ActivityIndicator, LogBox, Platform, View, StyleSheet } from "react-native";
import { Stack, useSegments, useRouter } from "expo-router";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

LogBox.ignoreAllLogs();

import { AuthProvider, useAuth } from "@/providers/auth-provider";
import { DatabaseProvider } from "@/providers/database-provider";
import { configureGoogleSignIn } from "@/lib/oauth";
import { LanguageProvider } from "@/providers/language-provider";
import { ThemeProvider, useTheme } from "@/providers/theme-provider";
import { useAccountLanguageSync } from "@/hooks/use-save-language";
import { useTranslation } from "@/hooks/use-translation";
import { OfflineBannerProvider } from "@/providers/offline-banner-provider";
import { SystemBars } from "@/components/system-bars";
import { HeaderCloseButton } from "@/components/navigation/header-close-button";
import {
  OfflineScreenLayout,
  offlineScreenLayout,
} from "@/components/navigation/offline-screen-layout";
import { ToastProvider } from "@/components/toast";
import { ModalOverlayHost } from "@/components/ui/modal-overlay";
import { isAboveModal } from "@/lib/sheet-presentation";
import { colors } from "@/theme/tokens";
import { markStartupBegin, markStartupEnd } from "@/lib/performance";

markStartupBegin();
configureGoogleSignIn();

/**
 * Screens an unauthenticated visitor may sit on without being bounced to login.
 *
 * `reset-password` is public because a recovery link cold-starts the app
 * straight onto it: Expo Router renders the screen before the deep-link handler
 * has established the session, and bouncing during that window would throw the
 * link away. With no session and no recovery in flight the screen shows its own
 * expired-link message.
 */
const PUBLIC_AUTH_SCREENS = new Set(["login", "signup", "forgot-password", "reset-password"]);

const RESET_PASSWORD_SCREEN = "reset-password";

/** The launch loading view's key with the OfflineBannerProvider (it has no route). */
const LOADING_SCREEN_KEY = "route-guard-loading";

export function RouteGuard({ children }: { children: React.ReactNode }) {
  const { user, isApproved, isLoading, isCheckingApproval, isRecovering } = useAuth();
  const { semantic } = useTheme();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (isLoading) return;

    const segmentArray = segments as string[];
    const inAuthGroup = segmentArray[0] === "(auth)";
    const isPublicAuthScreen = inAuthGroup && PUBLIC_AUTH_SCREENS.has(segmentArray[1]);

    // A recovery session is a real session, so this has to win over both the
    // approval gate and the signed-in redirect below — otherwise the reset
    // screen is unreachable and the user lands in the app with a password they
    // never chose. It does not depend on approval, so it need not wait for a check.
    if (isRecovering) {
      if (segmentArray[1] !== RESET_PASSWORD_SCREEN) {
        router.replace("/(auth)/reset-password");
      }
      return;
    }

    // An approval check in flight only holds routing. The screens stay mounted, so a manual
    // "Check approval status" keeps its result message and an open editor survives a re-check.
    // A signed-out user is never held: a check still in flight must not keep them in the app.
    if (isCheckingApproval && user) return;

    if (!user) {
      if (!isPublicAuthScreen) {
        // dismissTo pops back to a login screen already in the stack (e.g. under the
        // waiting screen) instead of pushing a second one, which would show a back button.
        // With no login in the stack it replaces the current screen.
        router.dismissTo("/(auth)/login");
      }
    } else if (!isApproved) {
      if (segmentArray[1] !== "waiting-for-approval") {
        router.replace("/(auth)/waiting-for-approval");
      }
    } else {
      if (inAuthGroup) {
        router.replace("/(tabs)");
      }
    }
  }, [user, isApproved, isLoading, isCheckingApproval, isRecovering, segments, router]);

  useEffect(() => {
    if (!isLoading && !isCheckingApproval) {
      markStartupEnd();
    }
  }, [isLoading, isCheckingApproval]);

  // Only the first auth read blanks the app. isLoading stays true through the launch-time
  // approval check, so nothing routes on a stale approval at start-up.
  // No header here either, so an offline banner takes the top of the screen.
  if (isLoading) {
    return (
      <OfflineScreenLayout screenKey={LOADING_SCREEN_KEY} headerless>
        <View
          style={[styles.loadingContainer, { backgroundColor: semantic.bg }]}
          testID="route-guard-loading"
        >
          <ActivityIndicator size="large" color={colors.primary[600]} />
        </View>
      </OfflineScreenLayout>
    );
  }

  return <>{children}</>;
}

// An iOS sheet's first screen has no back button. Search is a sheet, and a
// screen pushed above it (a note opened from Search) becomes another sheet, so
// each gets a close button there. Android shows them as ordinary screens with a
// back arrow.
const sheetCloseButton = (testID: string) =>
  Platform.OS === "ios" ? () => <HeaderCloseButton testID={testID} /> : undefined;

interface StackScreenProps {
  route: { key: string };
  navigation: { getState: () => { routes: readonly { key: string; name: string }[] } };
}

/** A close button for a screen that ends up above a modal, and so in a sheet of its own. */
function closeIfAboveModal({ route, navigation }: StackScreenProps, testID: string) {
  return isAboveModal(navigation.getState().routes, route.key)
    ? sheetCloseButton(testID)
    : undefined;
}

// Search is the one modal route (MODAL_ROUTES in src/lib/sheet-presentation.ts).
function searchScreenOptions({ t }: NativeTranslator) {
  return {
    title: t("native.search"),
    presentation: "modal" as const,
    headerLeft: sheetCloseButton("search-close"),
  };
}

function notebookScreenOptions(props: StackScreenProps) {
  return { title: "", headerLeft: closeIfAboveModal(props, "notebook-sheet-close") };
}

function noteScreenOptions(props: StackScreenProps, { t }: NativeTranslator) {
  return {
    title: "",
    headerBackTitle: t("notes.title"),
    headerLeft: closeIfAboveModal(props, "note-sheet-close"),
  };
}

/** Keeps the account's language, which its emails use, in line with the app's. */
function AccountLanguageSync() {
  useAccountLanguageSync();
  return null;
}

function ThemedStack() {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;

  return (
    <>
      <View style={[styles.rootContainer, { backgroundColor: semantic.bg }]}>
        {/* Each screen draws the offline banner below its own header, so it never
            covers the Back button; headerless screens get it at the very top.
            (tabs) is skipped here: its Tabs navigator does the same per tab. */}
        <Stack
          screenLayout={offlineScreenLayout}
          screenOptions={{
            headerStyle: { backgroundColor: semantic.bg },
            headerTintColor: semantic.fg,
            contentStyle: { backgroundColor: semantic.bg },
          }}
        >
          {/* The title is never shown as a header (headerShown: false), but iOS uses it as the
              back-button label on screens pushed from the tabs; without it that reads "(tabs)". */}
          <Stack.Screen
            name="(tabs)"
            options={{ headerShown: false, title: t("notebooks.title") }}
          />
          {/* Auth screens carry their own body headings, so a header title would repeat them.
              Login, reset and waiting have no header at all; sign-up and forgot-password keep an
              empty one for the back button. The titles stay: iOS uses them as the back label.
              Login replaces the app on sign-out, and "pop" makes that read as going back. */}
          <Stack.Screen
            name="(auth)/login"
            options={{
              title: t("auth.loginTitle"),
              headerShown: false,
              animationTypeForReplace: "pop",
            }}
          />
          <Stack.Screen
            name="(auth)/signup"
            options={{ title: t("native.auth.signupTitle"), headerTitle: "" }}
          />
          <Stack.Screen
            name="(auth)/forgot-password"
            options={{ title: t("auth.forgotTitle"), headerTitle: "" }}
          />
          <Stack.Screen
            name="(auth)/reset-password"
            options={{ title: t("auth.resetTitle"), headerShown: false, gestureEnabled: false }}
          />
          <Stack.Screen
            name="(auth)/waiting-for-approval"
            options={{ title: t("auth.inactiveTitle"), headerShown: false, gestureEnabled: false }}
          />
          {/* The notebook screen titles itself with the notebook's name once it loads. */}
          <Stack.Screen name="notebooks/[id]" options={notebookScreenOptions} />
          {/* The editor's title field is the title, so the header shows only the back
              button. Its label is "Notes" rather than the notebook's name. */}
          <Stack.Screen name="notes/[id]" options={(props) => noteScreenOptions(props, i18n)} />
          {/* The screen's own text says what happened, so the header shows only the back button. */}
          <Stack.Screen name="+not-found" options={{ title: "" }} />
          <Stack.Screen name="search" options={() => searchScreenOptions(i18n)} />
        </Stack>
      </View>
    </>
  );
}

export default function RootLayout() {
  return (
    <LanguageProvider>
      <ThemeProvider>
        <OfflineBannerProvider>
          {/* Above RouteGuard, so the bars follow the theme on the launch loading screen too. */}
          <SystemBars />
          <AuthProvider>
            <AccountLanguageSync />
            <ToastProvider>
              <DatabaseProvider>
                {/* Where dialogs draw on Android: above the navigator, in the app's own
                  window, so the system bars keep the in-app theme (ADR-0092). Inside
                  every app-wide provider, so a dialog reads the same contexts as in an
                  iOS Modal. */}
                <ModalOverlayHost>
                  <RouteGuard>
                    <ThemedStack />
                  </RouteGuard>
                </ModalOverlayHost>
              </DatabaseProvider>
            </ToastProvider>
          </AuthProvider>
        </OfflineBannerProvider>
      </ThemeProvider>
    </LanguageProvider>
  );
}

const styles = StyleSheet.create({
  rootContainer: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
