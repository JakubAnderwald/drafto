import { useState, useMemo } from "react";
import {
  ActivityIndicator,
  Text,
  View,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { MIN_PASSWORD_LENGTH, describeAuthError } from "@drafto/shared";

import { userMessageText } from "@/lib/user-message";
import { useTranslation } from "@/hooks/use-translation";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/password-input";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useOfflineBannerHeight } from "@/hooks/use-offline-banner-height";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/providers/auth-provider";
import { useTheme } from "@/providers/theme-provider";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { colors, fontSizes, layout, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

export default function ResetPasswordScreen() {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // The form sits in a narrow centred column on a wide window (ADR-0119).
  const { columnStyle } = useReadableLayout(layout.formMaxWidth);
  // No header above this screen, so it keeps its own content clear of the status bar.
  const { top: topInset } = useSafeAreaInsets();
  const messageInset = { paddingTop: topInset + spacing["2xl"] };
  // Offline, the banner sits above this screen; the keyboard is in window coordinates.
  const offlineBannerHeight = useOfflineBannerHeight();
  const router = useRouter();
  const { session, isRecovering, recoveryError, endRecovery, signOut } = useAuth();
  const { isConnected } = useNetworkStatus();
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // Backing out of a recovery session must not leave the user silently signed in
  // with a password they never set. If sign-out fails the recovery session is
  // still live, so recovery mode must survive too — ending it would let the
  // route guard hand that session straight to the main app.
  const handleBackToLogin = async () => {
    setLeaving(true);
    try {
      if (session) {
        await signOut();
      }
      endRecovery();
      // dismissTo, not replace: a link that arrived while the app sat on login pushed this
      // screen on top of it, and replacing would leave [login, login] with a back button.
      router.dismissTo("/(auth)/login");
    } catch (err) {
      console.error("Sign-out while leaving password recovery failed:", err);
      setRetryable(false);
      setError(t("native.auth.signOutFailed"));
    } finally {
      setLeaving(false);
    }
  };

  // A link that failed never replaced the session, so there is nothing orphaned
  // to clean up — dismissing must not sign out whoever was already logged in.
  const handleDismissRecovery = () => {
    endRecovery();
    if (!session) {
      router.dismissTo("/(auth)/login");
    }
  };

  const handleSubmit = async () => {
    if (password !== confirmPassword) {
      setRetryable(false);
      setError(t("auth.passwordsDontMatch"));
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      setRetryable(false);
      setError(t("auth.passwordTooShort", { min: MIN_PASSWORD_LENGTH }));
      return;
    }

    if (!isConnected) {
      setRetryable(true);
      setError(t("native.auth.offline"));
      return;
    }

    setError(null);
    setRetryable(false);
    setLoading(true);

    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });

      if (updateError) {
        setError(
          i18n.locale === "en" ? updateError.message : describeAuthError(updateError, i18n).message,
        );
        return;
      }

      // Keep the (now fully valid) session and let the route guard take over —
      // the same landing behaviour as the web flow.
      endRecovery();
    } catch (err) {
      console.error("Password update request failed:", err);
      setRetryable(true);
      setError(t("native.auth.offline"));
    } finally {
      setLoading(false);
    }
  };

  // Signing out flushes pending changes and wipes the local database, which can
  // take seconds. Without a state of its own the screen would sit on the form and
  // then flash the "verifying your reset link" spinner below as the session clears
  // mid-flight — both of which read as the app having hung.
  if (leaving) {
    return (
      <View style={[styles.messageContainer, messageInset]}>
        <ActivityIndicator size="large" color={colors.primary[600]} />
        <Text style={styles.messageText}>{t("native.auth.signingOut")}</Text>
      </View>
    );
  }

  if (recoveryError) {
    return (
      <View style={[styles.messageContainer, messageInset]}>
        <Text style={styles.title}>{t("native.auth.resetProblemTitle")}</Text>
        <Text style={styles.messageText}>{userMessageText(recoveryError, i18n)}</Text>
        <Button
          title={t(session ? "native.auth.continue" : "auth.backToLogin")}
          onPress={handleDismissRecovery}
          variant="secondary"
          fullWidth
          size="lg"
          testID="reset-password-dismiss"
        />
      </View>
    );
  }

  if (!session) {
    // Recovery in flight: the link was recognised but the session round-trip has
    // not landed yet. Without a session there is nothing to update, so waiting is
    // the only correct state.
    if (isRecovering) {
      return (
        <View style={[styles.messageContainer, messageInset]}>
          <ActivityIndicator size="large" color={colors.primary[600]} />
          <Text style={styles.messageText}>{t("native.auth.verifyingLink")}</Text>
        </View>
      );
    }

    return (
      <View style={[styles.messageContainer, messageInset]}>
        <Text style={styles.title}>{t("native.auth.resetProblemTitle")}</Text>
        <Text style={styles.messageText}>{t("native.auth.resetLinkInvalid")}</Text>
        <Button
          title={t("auth.backToLogin")}
          onPress={handleBackToLogin}
          variant="secondary"
          fullWidth
          size="lg"
          testID="reset-password-back-to-login"
        />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { paddingTop: topInset }]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={offlineBannerHeight}
    >
      <ScrollView
        contentContainerStyle={[styles.container, columnStyle]}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>{t("auth.resetTitle")}</Text>
        <Text style={styles.subtitle}>{t("native.auth.resetSubtitle")}</Text>

        {error && (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        <View style={styles.form}>
          <PasswordInput
            label={t("auth.newPassword")}
            placeholder={t("auth.passwordPlaceholder", { min: MIN_PASSWORD_LENGTH })}
            value={password}
            onChangeText={setPassword}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="new-password"
            textContentType="newPassword"
            editable={!loading}
            testID="new-password-input"
            containerStyle={styles.field}
          />

          <PasswordInput
            label={t("auth.confirmPassword")}
            placeholder={t("native.auth.repeatPasswordPlaceholder")}
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="new-password"
            textContentType="newPassword"
            editable={!loading}
            onSubmitEditing={handleSubmit}
            testID="confirm-password-input"
            containerStyle={styles.field}
          />

          <Button
            title={t(retryable ? "errors.tryAgain" : "auth.resetPassword")}
            onPress={handleSubmit}
            loading={loading}
            disabled={loading}
            fullWidth
            size="lg"
            testID="reset-password-submit"
            style={styles.submitButton}
          />
        </View>

        <View style={styles.footer}>
          <Button
            title={t("auth.backToLogin")}
            onPress={handleBackToLogin}
            variant="ghost"
            fullWidth
            testID="reset-password-back-to-login"
          />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    flex: {
      flex: 1,
    },
    container: {
      flexGrow: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing["2xl"],
    },
    messageContainer: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing["2xl"],
    },
    title: {
      fontSize: fontSizes["4xl"],
      fontWeight: "bold",
      marginBottom: spacing.sm,
      color: semantic.fg,
      textAlign: "center",
    },
    subtitle: {
      fontSize: fontSizes.xl,
      color: semantic.fgMuted,
      marginBottom: spacing["2xl"],
      textAlign: "center",
    },
    messageText: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
      textAlign: "center",
      marginTop: spacing.lg,
      marginBottom: spacing["2xl"],
    },
    errorContainer: {
      backgroundColor: semantic.errorBg,
      borderWidth: 1,
      borderColor: semantic.errorBorder,
      borderRadius: radii.md,
      padding: spacing.md,
      width: "100%",
      marginBottom: spacing.lg,
    },
    errorText: {
      color: semantic.errorText,
      fontSize: fontSizes.base,
      textAlign: "center",
    },
    form: {
      width: "100%",
    },
    field: {
      marginBottom: spacing.lg,
    },
    submitButton: {
      marginTop: spacing.sm,
    },
    footer: {
      marginTop: spacing.lg,
      width: "100%",
    },
  });
