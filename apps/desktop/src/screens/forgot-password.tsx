import { useState, useMemo } from "react";
import { Text, View, Pressable, StyleSheet } from "react-native";
import { describeAuthError, validateEmailField } from "@drafto/shared";

import { Message } from "@/components/message";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useNetworkStatus } from "@/hooks/use-network-status";
import { useTranslation } from "@/hooks/use-translation";
import { RECOVERY_REDIRECT_URL } from "@/lib/auth-recovery";
import { useAccessibilityAnnouncement } from "@/hooks/use-accessibility-announcement";
import { cryptoReady, supabase } from "@/lib/supabase";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

interface ForgotPasswordScreenProps {
  onNavigateToLogin?: () => void;
}

export function ForgotPasswordScreen({ onNavigateToLogin }: ForgotPasswordScreenProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const { isConnected } = useNetworkStatus();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [retryable, setRetryable] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Bumped by every submit, so an error that repeats the last one's words is still announced
  // to VoiceOver (PrimeTestLab 11035 review).
  const [submitAttempt, setSubmitAttempt] = useState(0);
  useAccessibilityAnnouncement(error, { queue: true, attempt: submitAttempt });

  const handleEmailChange = (value: string) => {
    setEmail(value);
    setEmailError(undefined);
  };

  const handleSubmit = async () => {
    setSubmitAttempt((attempt) => attempt + 1);
    const trimmed = email.trim();

    // An empty or malformed address is refused here, under the field (PrimeTestLab 11035 M-02).
    // Set in the same batch as the attempt bump, so a field error left by the last try (one the
    // server sent) is cleared now rather than spoken again while this request is in flight.
    const invalid = validateEmailField(email, i18n);
    setEmailError(invalid);
    if (invalid) {
      setRetryable(false);
      setError(null);
      return;
    }

    // Offline is a retry, not a failure — the request never left the device.
    if (!isConnected) {
      setRetryable(true);
      setError(t("native.auth.offline"));
      return;
    }

    setError(null);
    setRetryable(false);
    setLoading(true);

    try {
      // The reset link is a PKCE flow: wait for the S256 crypto (ADR-0062).
      await cryptoReady;
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(trimmed, {
        redirectTo: RECOVERY_REDIRECT_URL,
      });

      if (resetError) {
        const copy = describeAuthError(resetError, i18n);
        if (copy.field === "email") setEmailError(copy.message);
        else setError(copy.message);
        return;
      }

      setSentTo(trimmed);
    } catch (err) {
      // A thrown request is a transport failure (DNS, timeout, dropped Wi-Fi) —
      // offer the same retry rather than a dead end.
      console.error("Password reset request failed:", err);
      setRetryable(true);
      setError(t("native.auth.offline"));
    } finally {
      setLoading(false);
    }
  };

  if (sentTo) {
    return (
      <View style={styles.container}>
        <Text style={styles.title}>{t("auth.checkEmailTitle")}</Text>
        <Text style={styles.confirmationText}>
          <Message
            id="native.mac.resetLinkSent"
            values={{ email: <Text style={styles.strong}>{sentTo}</Text> }}
          />
        </Text>
        <Pressable onPress={onNavigateToLogin} disabled={!onNavigateToLogin}>
          <Text style={styles.link}>{t("auth.backToLogin")}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>{t("auth.forgotTitle")}</Text>
      <Text style={styles.subtitle}>{t("native.auth.forgotSubtitle")}</Text>

      {error && (
        <View
          style={styles.errorContainer}
          accessibilityRole="alert"
          testID="forgot-password-error"
        >
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      <View style={styles.form}>
        <View style={styles.field}>
          <Input
            testID="forgot-password-email-input"
            label={t("auth.email")}
            placeholder={t("auth.emailPlaceholder")}
            value={email}
            onChangeText={handleEmailChange}
            errorText={emailError}
            submitAttempt={submitAttempt}
            autoCapitalize="none"
            autoComplete="email"
            keyboardType="email-address"
            textContentType="emailAddress"
            editable={!loading}
            onSubmitEditing={handleSubmit}
          />
        </View>

        <Button
          title={retryable ? t("errors.tryAgain") : t("auth.sendResetLink")}
          onPress={handleSubmit}
          loading={loading}
          fullWidth
          size="lg"
          testID="forgot-password-submit"
        />
      </View>

      {/* The desktop client uses the PKCE flow, so the code verifier only exists
          in this install — a link opened on another device cannot complete. */}
      <Text style={styles.hint}>{t("native.mac.resetLinkHint")}</Text>

      <View style={styles.footer}>
        <Pressable onPress={onNavigateToLogin} disabled={!onNavigateToLogin}>
          <Text style={styles.link}>{t("auth.backToLogin")}</Text>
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
      textAlign: "center",
    },
    subtitle: {
      fontSize: fontSizes.xl,
      color: semantic.fgMuted,
      marginBottom: spacing["2xl"],
      textAlign: "center",
    },
    confirmationText: {
      fontSize: fontSizes.base,
      color: semantic.fgMuted,
      textAlign: "center",
      marginBottom: spacing["2xl"],
    },
    strong: {
      color: semantic.fg,
      fontWeight: "600",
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
    hint: {
      fontSize: fontSizes.sm,
      color: semantic.fgSubtle,
      textAlign: "center",
      marginTop: spacing.lg,
    },
    footer: {
      marginTop: spacing["2xl"],
    },
    link: {
      color: colors.primary[600],
      fontWeight: "600",
      fontSize: fontSizes.base,
    },
  });
