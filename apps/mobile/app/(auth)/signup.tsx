import { useState, useMemo } from "react";
import { Text, View, StyleSheet, KeyboardAvoidingView, Platform, ScrollView } from "react-native";
import { Link } from "expo-router";
import { useHeaderHeight } from "@react-navigation/elements";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  MIN_PASSWORD_LENGTH,
  SIGNUP_EMAIL_REDIRECT_URL,
  describeAuthError,
  hasFieldErrors,
  savedLanguageData,
  validateCredentials,
  type AuthFieldErrors,
} from "@drafto/shared";

import { useTranslation } from "@/hooks/use-translation";
import { useOfflineBannerHeight } from "@/hooks/use-offline-banner-height";
import { useErrorAnnouncement } from "@/hooks/use-error-announcement";
import { supabase } from "@/lib/supabase";
import { useTheme } from "@/providers/theme-provider";
import { useReadableLayout } from "@/hooks/use-readable-layout";
import { colors, fontSizes, layout, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";

export default function SignupScreen() {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // The form sits in a narrow centred column on a wide window (ADR-0119).
  const { columnStyle } = useReadableLayout(layout.formMaxWidth);
  // The keyboard is in window coordinates, so the offset is everything above this
  // view: the header (kept for its Back button) and, while offline, the banner below it.
  const keyboardOffset = useHeaderHeight() + useOfflineBannerHeight();
  const { bottom: bottomInset } = useSafeAreaInsets();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [loading, setLoading] = useState(false);
  // Bumped by every submit (and OAuth try), so an error that repeats the last one's words is
  // still announced to VoiceOver (PrimeTestLab 11035 review).
  const [submitAttempt, setSubmitAttempt] = useState(0);
  useErrorAnnouncement(error, submitAttempt);
  const [sentTo, setSentTo] = useState<string | null>(null);

  const handleEmailChange = (value: string) => {
    setEmail(value);
    setFieldErrors((current) => ({ ...current, email: undefined }));
  };

  const handlePasswordChange = (value: string) => {
    setPassword(value);
    setFieldErrors((current) => ({ ...current, password: undefined }));
  };

  const handleOAuthError = (message: string) => {
    setSubmitAttempt((attempt) => attempt + 1);
    setError(message);
  };

  const handleSignup = async () => {
    setSubmitAttempt((attempt) => attempt + 1);
    const trimmedEmail = email.trim();
    // Both fields are checked on every submit, so the user sees every problem at once, and a
    // malformed address never reaches Supabase (PrimeTestLab 11035 M-02).
    const validation = validateCredentials({ email, password }, "signup", i18n);
    setFieldErrors(validation);
    if (hasFieldErrors(validation)) {
      setError(null);
      return;
    }

    setError(null);
    setLoading(true);

    try {
      const { data, error: signUpError } = await supabase.auth.signUp({
        email: trimmedEmail,
        password,
        options: {
          emailRedirectTo: SIGNUP_EMAIL_REDIRECT_URL,
          // The confirmation email is already in this language.
          data: savedLanguageData(i18n.locale),
        },
      });

      if (signUpError) {
        const copy = describeAuthError(signUpError, i18n);
        if (copy.field) setFieldErrors({ [copy.field]: copy.message });
        else setError(copy.message);
        return;
      }

      // With email confirmation on, sign-up returns no session: the user has to confirm the
      // address first. Navigating anywhere now would only bounce off the route guard, so say
      // what happens next instead. With a session, the auth state change routes the user on.
      if (!data.session) {
        setSentTo(trimmedEmail);
      }
    } finally {
      setLoading(false);
    }
  };

  if (sentTo) {
    return (
      <View style={styles.confirmationContainer} testID="signup-check-email">
        <Text style={styles.title} accessibilityRole="header">
          {t("auth.checkEmailTitle")}
        </Text>
        <Text style={styles.sentTo}>{sentTo}</Text>
        <Text style={styles.confirmationText}>{t("auth.signupConfirmationSent")}</Text>
        <Link href="/(auth)/login" dismissTo style={styles.link}>
          {t("auth.backToLogin")}
        </Link>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={keyboardOffset}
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
        <Text style={styles.title}>{t("native.auth.signupTitle")}</Text>
        <Text style={styles.subtitle}>{t("native.auth.signupSubtitle")}</Text>

        {error && (
          <View
            style={styles.errorContainer}
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            testID="signup-error"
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
            testID="signup-email-input"
            containerStyle={styles.field}
          />

          <PasswordInput
            label={t("auth.password")}
            placeholder={t("auth.passwordPlaceholder", { min: MIN_PASSWORD_LENGTH })}
            value={password}
            onChangeText={handlePasswordChange}
            errorText={fieldErrors.password}
            submitAttempt={submitAttempt}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="new-password"
            textContentType="newPassword"
            editable={!loading}
            onSubmitEditing={handleSignup}
            testID="signup-password-input"
            containerStyle={styles.field}
          />

          <Button
            title={t("auth.signup")}
            onPress={handleSignup}
            loading={loading}
            disabled={loading}
            fullWidth
            size="lg"
            accessibilityLabel={t("auth.signup")}
            testID="signup-submit"
            style={styles.submitButton}
          />
        </View>

        <OAuthButtons onError={handleOAuthError} />

        <View style={styles.footer}>
          <Text style={styles.footerText}>
            {t("auth.haveAccount")}{" "}
            <Link href="/(auth)/login" dismissTo style={styles.link}>
              {t("auth.login")}
            </Link>
          </Text>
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
    confirmationContainer: {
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
    sentTo: {
      fontSize: fontSizes.base,
      fontWeight: "600",
      color: semantic.fg,
      textAlign: "center",
      marginBottom: spacing.md,
    },
    confirmationText: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
      textAlign: "center",
      marginBottom: spacing["2xl"],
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
      fontSize: fontSizes.base,
    },
  });
