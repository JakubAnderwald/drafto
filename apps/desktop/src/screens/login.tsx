import { useState, useMemo } from "react";
import { Text, View, Pressable, StyleSheet } from "react-native";
import {
  describeAuthError,
  hasFieldErrors,
  validateCredentials,
  type AuthFieldErrors,
} from "@drafto/shared";

import { clearAccountDeletedNotice, useAccountDeletedNotice } from "@/lib/account-deleted-notice";
import { useAccessibilityAnnouncement } from "@/hooks/use-accessibility-announcement";
import { useTranslation } from "@/hooks/use-translation";
import { supabase } from "@/lib/supabase";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";

interface LoginScreenProps {
  onNavigateToSignup?: () => void;
  onNavigateToForgotPassword?: () => void;
}

export function LoginScreen({ onNavigateToSignup, onNavigateToForgotPassword }: LoginScreenProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [loading, setLoading] = useState(false);
  // Bumped by every submit (and OAuth try), so an error that repeats the last one's words is
  // still announced to VoiceOver (PrimeTestLab 11035 review).
  const [submitAttempt, setSubmitAttempt] = useState(0);
  useAccessibilityAnnouncement(error, { queue: true, attempt: submitAttempt });
  const accountDeleted = useAccountDeletedNotice();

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

  const handleLogin = async () => {
    setSubmitAttempt((attempt) => attempt + 1);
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
    <View style={styles.container}>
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
        <View style={styles.errorContainer} accessibilityRole="alert" testID="login-error">
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      <View style={styles.form}>
        <View style={styles.field}>
          <Input
            testID="email-input"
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
          />
        </View>

        <View style={styles.field}>
          <PasswordInput
            testID="password-input"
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
          />
        </View>

        <Button
          title={t("auth.login")}
          onPress={handleLogin}
          loading={loading}
          fullWidth
          size="lg"
        />
      </View>

      <OAuthButtons onError={handleOAuthError} />

      <View style={styles.footer}>
        <Pressable onPress={onNavigateToSignup} disabled={!onNavigateToSignup}>
          <Text style={styles.footerText}>
            {t("auth.noAccount")} <Text style={styles.link}>{t("auth.signup")}</Text>
          </Text>
        </Pressable>
        <Pressable
          onPress={onNavigateToForgotPassword}
          disabled={!onNavigateToForgotPassword}
          style={styles.forgotPassword}
          testID="forgot-password-link"
        >
          <Text style={styles.link}>{t("auth.forgotLink")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing["2xl"],
      maxWidth: 400,
      alignSelf: "center",
      width: "100%",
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
    forgotPassword: {
      marginTop: spacing.md,
      alignItems: "center",
    },
  });
