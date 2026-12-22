import { englishTranslator, type Translator } from "../i18n/translator";

/** The message and confirm-button label of the confirmation shown before a sign-out. */
export interface SignOutCopy {
  message: string;
  confirmLabel: string;
}

/**
 * The unsynced-changes warning. The macOS In-Test harness (apps/desktop/e2e/in-test/lib/app.sh,
 * sign_out_confirm_copy) matches this wording, so change both together.
 */
export function describeUnsyncedLoss(count: number, i18n: Translator = englishTranslator): string {
  return i18n.t("common.unsyncedLoss", { count });
}

/**
 * What the sign-out confirmation on mobile and desktop says (useSafeSignOut): how many changes
 * would be lost, a reassurance when nothing is pending, or a generic warning when the count
 * could not be read (`null`).
 */
export function describeSignOut(
  pending: number | null,
  i18n: Translator = englishTranslator,
): SignOutCopy {
  if (pending === null) {
    return { message: i18n.t("common.signOutUnknown"), confirmLabel: i18n.t("common.signOut") };
  }
  if (pending > 0) {
    return {
      message: describeUnsyncedLoss(pending, i18n),
      confirmLabel: i18n.t("common.signOutAnyway"),
    };
  }
  return { message: i18n.t("common.signOutSynced"), confirmLabel: i18n.t("common.signOut") };
}
