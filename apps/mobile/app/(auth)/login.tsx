import { useEffect, useState, useMemo } from "react";
import { Text, View, StyleSheet, KeyboardAvoidingView, Platform, ScrollView } from "react-native";
import { Link } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  describeAuthError,
  hasFieldErrors,
  validateCredentials,
  type AuthFieldErrors,
} from "@drafto/shared";

import { userMessageText } from "@/lib/user-message";
import { useTranslation } from "@/hooks/use-translation";
import { clearAccountDeletedNotice, useAccountDeletedNotice } from "@/lib/account-deleted-notice";
import { clearAuthCallbackError, useAuthCallbackError } from "@/lib/auth-callback-errors";
import { useErrorAnnouncement } from "@/hooks/use-error-announcement";
import { supabase } from "@/lib/supabase";
import { useTheme } from "@/providers/theme-provider";
import { useOfflineBannerHeight } from "@/hooks/use-offline-banner-height";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { colors, fontSizes, layout, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";

export default function LoginScreen() {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // The form sits in a narrow centred column on a wide window (ADR-0119).
  const { columnStyle } = useReadableLayout(layout.formMaxWidth);
  // No header above this screen, so it keeps its own content clear of the status bar.
  const { top: topInset, bottom: bottomInset } = useSafeAreaInsets();
  // Offline, the banner sits above this screen; the keyboard is in window coordinates.
  const offlineBannerHeight = useOfflineBannerHeight();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [loading, setLoading] = useState(false);
  // Bumped by every submit (and OAuth try), so an error that repeats the last one's words is
  // still announced to VoiceOver (PrimeTestLab 11035 review).
  const [submitAttempt, setSubmitAttempt] = useState(0);
  useErrorAnnouncement(error, submitAttempt);

  const handleEmailChange = (value: string) => {
    setEmail(value);
    setFieldErrors((current) => ({ ...current, email: undefined }));
  };

  const handlePasswordChange = (value: string) => {
    setPassword(value);
    setFieldErrors((current) => ({ ...current, password: undefined }));
  };

  // Apple sign-in on Android can finish outside this screen's own flow (a cold
  // start after Android killed the app); its error still belongs here.
  const callbackError = useAuthCallbackError();
  useEffect(() => {
    if (callbackError) setError(userMessageText(callbackError, i18n));
  }, [callbackError, i18n]);

  const accountDeleted = useAccountDeletedNotice();

  const handleOAuthError = (message: string) => {
    setSubmitAttempt((attempt) => attempt + 1);
    setError(message);
  };

  const handleLogin = async () => {
    setSubmitAttempt((attempt) => attempt + 1);
    clearAuthCallbackError();
    clearAccountDeletedNotice();
    // A malformed address is refused here, before any request (PrimeTestLab 11035 M-02).
    const validation = validateCredentials({ email, password }, "login", i18n);
    setFieldErrors(validation);
    if (hasFieldErrors(validation)) {
      setError(null);
      return;
    }

    setError(null);
    setLoading(true);

    try {
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });

      if (signInError) {
        const copy = describeAuthError(signInError, i18n);
        if (copy.field) setFieldErrors({ [copy.field]: copy.message });
        else setError(copy.message);
      }
      // Navigation is handled by the auth provider via onAuthStateChange
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { paddingTop: topInset }]}
      testID="login-screen"
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={offlineBannerHeight}
    >
      <ScrollView
        // Android's navigation buttons lie over the screen: the last link scrolls clear of them.
        contentContainerStyle={[
          styles.container,
          { paddingBottom: spacing["2xl"] + bottomInset },
          columnStyle,
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>{t("auth.loginTitle")}</Text>
        <Text style={styles.subtitle}>{t("native.auth.loginSubtitle")}</Text>

        {accountDeleted && (
          <View
            style={styles.successContainer}
            accessibilityRole="alert"
            testID="account-deleted-notice"
          >
            <Text style={styles.successText}>{t("auth.accountDeleted")}</Text>
          </View>
        )}

        {error && (
          <View
            style={styles.errorContainer}
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            testID="login-error"
          >
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        <View style={styles.form}>
          <Input
            label={t("auth.email")}
            placeholder={t("auth.emailPlaceholder")}
            value={email}
            onChangeText={handleEmailChange}
            errorText={fieldErrors.email}
            submitAttempt={submitAttempt}
            autoCapitalize="none"
            autoComplete="email"
            keyboardType="email-address"
            textContentType="emailAddress"
            editable={!loading}
            testID="email-input"
            containerStyle={styles.field}
          />

          <PasswordInput
            label={t("auth.password")}
            placeholder={t("native.auth.passwordPlaceholder")}
            value={password}
            onChangeText={handlePasswordChange}
            errorText={fieldErrors.password}
            submitAttempt={submitAttempt}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="password"
            textContentType="password"
            editable={!loading}
            onSubmitEditing={handleLogin}
            testID="password-input"
            containerStyle={styles.field}
          />

          <Button
            title={t("auth.login")}
            onPress={handleLogin}
            loading={loading}
            disabled={loading}
            fullWidth
            size="lg"
            testID="login-button"
            accessibilityLabel={t("auth.login")}
            style={styles.submitButton}
          />
        </View>

        <OAuthButtons onError={handleOAuthError} />

        <View style={styles.footer}>
          <Text style={styles.footerText}>
            {t("auth.noAccount")}{" "}
            <Link href="/(auth)/signup" style={styles.link} testID="signup-link">
              {t("auth.signup")}
            </Link>
          </Text>
          <Link
            href="/(auth)/forgot-password"
            style={[styles.link, styles.forgotPasswordLink]}
            testID="forgot-password-link"
          >
            {t("auth.forgotLink")}
          </Link>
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
    title: {
      fontSize: fontSizes["4xl"],
      fontWeight: "bold",
      marginBottom: spacing.sm,
      color: semantic.fg,
    },
    subtitle: {
      fontSize: fontSizes.xl,
      color: semantic.fgMuted,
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
    successContainer: {
      backgroundColor: semantic.successBg,
      borderRadius: radii.md,
      padding: spacing.md,
      width: "100%",
      marginBottom: spacing.lg,
    },
    successText: {
      color: semantic.successText,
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
      marginTop: spacing["2xl"],
    },
    footerText: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
    },
    link: {
      color: colors.primary[600],
      fontWeight: "600",
    },
    forgotPasswordLink: {
      marginTop: spacing.md,
      fontSize: fontSizes.base,
    },
  });
