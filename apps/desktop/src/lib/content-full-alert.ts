import { Alert } from "react-native";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

/**
 * Tells the user that notes were left unsynced for the content quota (ADR 0090).
 * Desktop has no toast, so it is an alert. The database provider calls it once when
 * notes first stop fitting, not on each sync that retries them.
 */
export function showContentFullAlert(message: string, { t }: NativeTranslator): void {
  Alert.alert(t("native.mac.notesFullTitle"), message);
}
