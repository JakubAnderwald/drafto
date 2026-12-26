import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import {
  ACCOUNT_DELETE_CONFIRMATION,
  appleDeletionNotice,
  describeAccountDeletionFailure,
  type AccountDeletionResult,
  type AppleRevocationGrant,
} from "@drafto/shared";

import { Button } from "@/components/ui/button";
import { useAppleDeletionConfirmation } from "@/hooks/use-apple-deletion-confirmation";
import { useTranslation } from "@/hooks/use-translation";
import { startAppleConfirmation, type AppleConfirmation } from "@/lib/apple-revocation";
import { useTheme } from "@/providers/theme-provider";
import { fontFamily, fontSizes, radii, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

type AccountDeletionFailure = Exclude<AccountDeletionResult, { status: "ok" }>;

interface DeleteAccountPanelProps {
  onCancel: () => void;
  /**
   * Sends the deletion. Resolving `ok` means the auth provider has already signed out.
   * After the Apple step it gets Apple's grant (absent when skipped or refused) and the
   * id of the user who started it, so a session that switched meanwhile is not deleted.
   */
  onConfirm: (
    appleRevocation?: AppleRevocationGrant,
    confirmedUserId?: string,
  ) => Promise<AccountDeletionResult>;
  /** Deletion needs the server, so the confirm button stays disabled while offline. */
  isOffline?: boolean;
  /**
   * Stops the panel from starting a deletion, without the offline note, e.g. during a sign-out:
   * confirm and Continue without Apple are disabled, and an Apple answer that lands meanwhile
   * deletes nothing.
   */
  disabled?: boolean;
}

/**
 * Inline type-`DELETE`-to-confirm step for account deletion. Inline rather than a
 * `Modal`: `Modal` is unproven on react-native-macos, and the
 * sidebar already hosts inline `TextInput`s.
 *
 * An Apple-linked user first confirms with Apple in the browser. The browser tells the
 * app nothing when its tab is closed, so the waiting state offers **Continue without
 * Apple** (deletes now) and **Cancel** (deletes nothing). There is no timeout: it would
 * delete the account with no one watching. Sign out still works during the wait. Both wipe
 * the device, so while a sign-out runs Continue without Apple is disabled, and an Apple answer
 * that lands then is dropped and deletes nothing. A sign-out that ends without signing out
 * leaves the wait open.
 */
export function DeleteAccountPanel({
  onCancel,
  onConfirm,
  isOffline = false,
  disabled = false,
}: DeleteAccountPanelProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const apple = useAppleDeletionConfirmation();

  const [confirmation, setConfirmation] = useState("");
  const [isPending, setIsPending] = useState(false);
  const [failure, setFailure] = useState<AccountDeletionFailure | null>(null);
  const [isWaitingForApple, setIsWaitingForApple] = useState(false);
  // The Apple step in progress. Cleared by Cancel and on unmount, so a grant that lands
  // afterwards deletes nothing.
  const appleConfirmationRef = useRef<AppleConfirmation | null>(null);
  // A ref, not state, so a double click inside one frame cannot send two requests.
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // `disabled` for the end of the Apple step, which runs outside a render. Updated after
  // commit, so a render React discards cannot leave its value behind.
  const disabledRef = useRef(disabled);
  useLayoutEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingApple = appleConfirmationRef.current;
      appleConfirmationRef.current = null;
      pendingApple?.skip();
    };
  }, []);

  const isBusy = isPending || isWaitingForApple;
  const canConfirm =
    confirmation.trim() === ACCOUNT_DELETE_CONFIRMATION && !isBusy && !isOffline && !disabled;

  const handleConfirm = async () => {
    if (!canConfirm || inFlightRef.current) return;
    inFlightRef.current = true;
    setFailure(null);

    if (!apple.required) {
      await sendDeletion();
      return;
    }

    const confirmedUserId = apple.userId ?? undefined;
    const appleConfirmation = startAppleConfirmation();
    appleConfirmationRef.current = appleConfirmation;
    setIsWaitingForApple(true);
    const grant = await appleConfirmation.grant;
    // Cancelled or unmounted while Apple was open: nothing is deleted.
    if (!mountedRef.current || appleConfirmationRef.current !== appleConfirmation) return;
    appleConfirmationRef.current = null;
    setIsWaitingForApple(false);
    // A sign-out is running (the sidebar disables the panel meanwhile). Both wipe the device, so
    // they never overlap: Apple's answer is dropped, as on Cancel, and nothing is deleted.
    if (disabledRef.current) {
      inFlightRef.current = false;
      return;
    }
    await sendDeletion(grant ?? undefined, confirmedUserId);
  };

  const continueWithoutApple = () => {
    appleConfirmationRef.current?.skip();
  };

  const cancelAppleStep = () => {
    const pendingApple = appleConfirmationRef.current;
    appleConfirmationRef.current = null;
    pendingApple?.skip();
    inFlightRef.current = false;
    setIsWaitingForApple(false);
  };

  const sendDeletion = async (...args: Parameters<DeleteAccountPanelProps["onConfirm"]>) => {
    setIsPending(true);
    let result: AccountDeletionResult;
    try {
      result = await onConfirm(...args);
    } catch (err) {
      console.error("Account deletion failed:", err);
      result = { status: "failed", httpStatus: 0 };
    }

    // On success the session is gone and the navigator swaps to the login screen,
    // unmounting this panel — stay pending until then rather than re-enabling it.
    if (!mountedRef.current || result.status === "ok") return;
    inFlightRef.current = false;
    setIsPending(false);
    setFailure(result);
  };

  const prompt = t("account.deleteTypeToConfirm", { word: ACCOUNT_DELETE_CONFIRMATION });

  return (
    <View style={styles.container}>
      <Text style={styles.warning}>{t("account.deleteWarning")}</Text>
      {apple.required ? (
        <Text testID="delete-account-apple-notice" style={styles.note}>
          {appleDeletionNotice("browser", i18n)}
        </Text>
      ) : null}

      <Text style={styles.label}>{prompt}</Text>
      <TextInput
        testID="delete-account-input"
        style={styles.input}
        value={confirmation}
        onChangeText={setConfirmation}
        placeholder={ACCOUNT_DELETE_CONFIRMATION}
        placeholderTextColor={semantic.fgSubtle}
        accessibilityLabel={prompt}
        autoCorrect={false}
        editable={!isBusy}
        autoFocus
        // @ts-expect-error -- RN macOS supports onKeyDown but types are incomplete
        onKeyDown={(e: { nativeEvent: { key: string } }) => {
          if (e.nativeEvent.key === "Escape" && !isBusy) {
            onCancel();
          }
        }}
      />

      {isOffline ? <Text style={styles.note}>{t("native.settings.deleteOffline")}</Text> : null}
      {failure ? (
        <Text style={styles.error} accessibilityRole="alert">
          {describeAccountDeletionFailure(failure, i18n)}
        </Text>
      ) : null}

      {isWaitingForApple ? (
        <View style={styles.actions}>
          <Text testID="delete-account-apple-waiting" style={styles.label}>
            {t("native.mac.appleWaiting")}
          </Text>
          <Button
            testID="delete-account-apple-skip"
            title={t("native.mac.appleSkip")}
            variant="danger"
            size="sm"
            fullWidth
            onPress={continueWithoutApple}
            disabled={disabled}
          />
          <Button
            testID="delete-account-apple-cancel"
            title={t("common.cancel")}
            variant="secondary"
            size="sm"
            fullWidth
            onPress={cancelAppleStep}
          />
        </View>
      ) : (
        <View style={styles.actions}>
          <Button
            testID="delete-account-confirm"
            title={t("account.deleteTitle")}
            variant="danger"
            size="sm"
            fullWidth
            onPress={handleConfirm}
            disabled={!canConfirm}
            loading={isPending}
          />
          <Button
            testID="delete-account-cancel"
            title={t("common.cancel")}
            variant="secondary"
            size="sm"
            fullWidth
            onPress={onCancel}
            disabled={isPending}
          />
        </View>
      )}
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    container: {
      marginTop: spacing.sm,
      padding: spacing.sm,
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: semantic.errorBorder,
      borderRadius: radii.md,
      backgroundColor: semantic.errorBg,
    },
    warning: {
      fontSize: fontSizes.sm,
      color: semantic.fg,
      fontFamily: fontFamily.sans,
    },
    label: {
      fontSize: fontSizes.sm,
      fontWeight: "600",
      color: semantic.fgMuted,
      fontFamily: fontFamily.sans,
    },
    input: {
      fontSize: fontSizes.base,
      color: semantic.fg,
      backgroundColor: semantic.bg,
      borderWidth: 1,
      borderColor: semantic.borderStrong,
      borderRadius: radii.sm,
      padding: spacing.xs,
      paddingHorizontal: spacing.sm,
      fontFamily: fontFamily.sans,
    },
    note: {
      fontSize: fontSizes.sm,
      color: semantic.fgMuted,
      fontFamily: fontFamily.sans,
    },
    error: {
      fontSize: fontSizes.sm,
      color: semantic.errorText,
      fontFamily: fontFamily.sans,
    },
    actions: {
      gap: spacing.xs,
    },
  });
