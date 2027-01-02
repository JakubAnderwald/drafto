import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  ACCOUNT_DELETE_CONFIRMATION,
  appleDeletionNotice,
  describeAccountDeletionFailure,
  type AccountDeletionResult,
} from "@drafto/shared";

import { useTranslation } from "@/hooks/use-translation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ModalOverlay } from "@/components/ui/modal-overlay";
import { useAppleDeletionConfirmation } from "@/hooks/use-apple-deletion-confirmation";
import { useTheme } from "@/providers/theme-provider";
import { colors, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

export interface DeleteAccountDialogProps {
  visible: boolean;
  onCancel: () => void;
  /** Performs the deletion. On `ok` the auth state change routes the user to login. */
  onConfirm: () => Promise<AccountDeletionResult>;
}

/**
 * Type-to-confirm dialog for permanent account deletion. The destructive button
 * stays disabled until the exact confirmation word is entered, and while a
 * request is in flight. Failures are shown inline and keep the dialog open.
 */
export function DeleteAccountDialog({ visible, onCancel, onConfirm }: DeleteAccountDialogProps) {
  const { semantic } = useTheme();
  const i18n = useTranslation();
  const { t } = i18n;
  const confirmPrompt = t("account.deleteTypeToConfirm", { word: ACCOUNT_DELETE_CONFIRMATION });
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  // Deleting an Apple-linked account asks Apple to confirm first, so its tokens can be revoked:
  // the native sheet on iOS, Apple's page in the browser on Android.
  const appleConfirmation = useAppleDeletionConfirmation();
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Guards against a double tap firing two requests before `pending` re-renders.
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  // TalkBack's focus moves here when the dialog opens on Android.
  const titleRef = useRef<Text>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Every opening starts from a blank, error-free form.
  useEffect(() => {
    if (!visible) {
      setConfirmation("");
      setError(null);
      setPending(false);
      pendingRef.current = false;
    }
  }, [visible]);

  const canConfirm = confirmation.trim() === ACCOUNT_DELETE_CONFIRMATION && !pending;

  const handleCancel = () => {
    if (pendingRef.current) return;
    onCancel();
  };

  const handleConfirm = async () => {
    if (pendingRef.current || confirmation.trim() !== ACCOUNT_DELETE_CONFIRMATION) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);

    let result: AccountDeletionResult;
    try {
      result = await onConfirm();
    } catch (err) {
      console.error("Account deletion request threw:", err);
      result = { status: "failed", httpStatus: 0 };
    }

    // On success the signed-out session unmounts this screen; nothing to update.
    if (result.status === "ok" || !mountedRef.current) return;

    pendingRef.current = false;
    setPending(false);
    setError(describeAccountDeletionFailure(result, i18n));
  };

  return (
    // Not an RN Modal: on Android that is a window of its own, whose navigation
    // bar follows the OS theme instead of the app's (#862, ADR-0092).
    <ModalOverlay
      visible={visible}
      onRequestClose={handleCancel}
      initialFocusRef={titleRef}
      testID="delete-account-dialog"
    >
      {/* On Android the overlay shares the app's edge-to-edge window, which the
          keyboard doesn't resize, so the view gives up the keyboard's height. */}
      <KeyboardAvoidingView
        style={styles.overlay}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <View style={styles.backdrop} />
        <View
          style={styles.card}
          accessibilityViewIsModal
          accessibilityLabel={t("native.deleteAccount.label")}
        >
          {/* The text scrolls and the buttons stay pinned, so both actions remain reachable on a
              small screen, with large text, or with the keyboard open. */}
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.body}
            keyboardShouldPersistTaps="handled"
            testID="delete-account-scroll"
          >
            <Text ref={titleRef} style={styles.title} accessibilityRole="header">
              {t("native.deleteAccount.title")}
            </Text>
            <Text style={styles.warning}>{t("account.deleteWarning")}</Text>
            {appleConfirmation ? (
              <Text style={styles.warning} testID="delete-account-apple-notice">
                {appleDeletionNotice(appleConfirmation, i18n)}
              </Text>
            ) : null}

            <Input
              label={confirmPrompt}
              accessibilityLabel={confirmPrompt}
              value={confirmation}
              onChangeText={setConfirmation}
              placeholder={ACCOUNT_DELETE_CONFIRMATION}
              autoCapitalize="characters"
              autoCorrect={false}
              autoComplete="off"
              editable={!pending}
              testID="delete-account-input"
            />

            {error ? (
              <View
                style={styles.errorContainer}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                testID="delete-account-error"
              >
                <Text style={styles.errorText}>{error}</Text>
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.actions}>
            <Button
              title={t("common.cancel")}
              variant="secondary"
              onPress={handleCancel}
              disabled={pending}
              style={styles.action}
              testID="delete-account-cancel"
            />
            <Button
              title={t("account.deleteTitle")}
              variant="danger"
              onPress={handleConfirm}
              disabled={!canConfirm}
              loading={pending}
              style={styles.action}
              testID="delete-account-confirm"
            />
          </View>
        </View>
      </KeyboardAvoidingView>
    </ModalOverlay>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      justifyContent: "center",
      padding: spacing.lg,
    },
    backdrop: {
      ...StyleSheet.absoluteFillObject,
      backgroundColor: colors.black,
      opacity: 0.5,
    },
    card: {
      backgroundColor: semantic.bg,
      borderRadius: radii.lg,
      maxHeight: "100%",
      overflow: "hidden",
    },
    scroll: {
      flexGrow: 0,
      flexShrink: 1,
    },
    body: {
      padding: spacing.xl,
      paddingBottom: spacing.md,
      gap: spacing.md,
    },
    title: {
      fontSize: fontSizes["2xl"],
      fontWeight: "700",
      color: semantic.fg,
    },
    warning: {
      fontSize: fontSizes.base,
      lineHeight: 20,
      color: semantic.fgMuted,
    },
    errorContainer: {
      backgroundColor: semantic.errorBg,
      borderWidth: 1,
      borderColor: semantic.errorBorder,
      borderRadius: radii.md,
      padding: spacing.md,
    },
    errorText: {
      fontSize: fontSizes.base,
      color: semantic.errorText,
    },
    actions: {
      flexDirection: "row",
      gap: spacing.sm,
      paddingHorizontal: spacing.xl,
      paddingTop: spacing.xs,
      paddingBottom: spacing.xl,
    },
    action: {
      flex: 1,
    },
  });
