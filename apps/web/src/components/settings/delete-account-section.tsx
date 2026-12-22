"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import {
  ACCOUNT_DELETE_CONFIRMATION,
  appleDeletionNotice,
  describeAccountDeletionFailure,
  requestAccountDeletion,
  type AppleRevocationGrant,
} from "@drafto/shared";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAppleDeletionConfirmation } from "@/hooks/use-apple-deletion-confirmation";
import { getLoadedAppleIdAuth } from "@/lib/apple/apple-js";
import { requestAppleRevocationGrant } from "@/lib/apple/request-apple-revocation-grant";
import { useTranslation } from "@/hooks/use-translation";
import { cn } from "@/lib/cn";
import { createClient } from "@/lib/supabase/client";

const ACCOUNT_DELETED_URL = "/login?deleted=1";

/**
 * True while the browser is still signed in as `userId`. Apple's popup can take a
 * while, and the deletion uses this browser's session cookie, so it must not run
 * for a different account than the one the user confirmed for.
 */
async function isStillSignedInAs(userId: string): Promise<boolean> {
  try {
    const { data } = await createClient().auth.getUser();
    return data.user?.id === userId;
  } catch {
    return false;
  }
}

/**
 * Ends the browser session after the server has deleted the account. `local`
 * scope only clears this browser: the server already ended every session when
 * it deleted the user. A failure here must not strand the user on a settings
 * page for an account that no longer exists, so it is reported and ignored.
 */
async function signOutLocally(): Promise<void> {
  try {
    const { error } = await createClient().auth.signOut({ scope: "local" });
    if (error) {
      Sentry.captureException(error, { extra: { where: "delete-account-section:signOut" } });
    }
  } catch (err) {
    Sentry.captureException(err, { extra: { where: "delete-account-section:signOut" } });
  }
}

export interface DeleteAccountSectionProps {
  className?: string;
}

export function DeleteAccountSection({ className }: DeleteAccountSectionProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const router = useRouter();
  const inputId = useId();
  const [confirming, setConfirming] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const appleStep = useAppleDeletionConfirmation(confirming);

  // Waits for the Apple lookup and Apple's script too, so an Apple-linked user
  // can't confirm before the dialog knows to show the notice and can ask Apple.
  const canConfirm =
    !pending && appleStep.ready && confirmation.trim() === ACCOUNT_DELETE_CONFIRMATION;

  function closeDialog() {
    // The request is already on its way; closing the dialog would hide its outcome.
    if (pending) return;
    setConfirming(false);
    setConfirmation("");
    setError(null);
  }

  async function handleConfirm() {
    if (!canConfirm) return;
    setPending(true);
    setError(null);

    let appleRevocation: AppleRevocationGrant | undefined;
    if (appleStep.applies && appleStep.userId) {
      // Opens Apple's popup before the first await, so the browser allows it. A
      // cancelled or failed step resolves null and the account is still deleted.
      const grant = await requestAppleRevocationGrant(getLoadedAppleIdAuth());
      if (!(await isStillSignedInAs(appleStep.userId))) {
        setError(describeAccountDeletionFailure({ status: "unauthorized" }, i18n));
        setPending(false);
        return;
      }
      appleRevocation = grant ?? undefined;
    }

    const result = await requestAccountDeletion({ baseUrl: "", appleRevocation });
    if (result.status !== "ok") {
      setError(describeAccountDeletionFailure(result, i18n));
      setPending(false);
      return;
    }

    // Stay pending until the redirect lands, so the confirm button can't fire twice.
    await signOutLocally();
    router.replace(ACCOUNT_DELETED_URL);
  }

  return (
    <Card className={cn("border-error border", className)} data-testid="delete-account-section">
      <CardHeader>
        <h2 className="text-error text-lg font-semibold">{t("account.deleteTitle")}</h2>
        <p className="text-fg-muted text-sm">{t("account.deleteWarning")}</p>
      </CardHeader>
      <CardBody>
        {confirming ? (
          <ConfirmDialog
            title={t("account.deleteConfirmTitle")}
            confirmLabel={t("account.deleteTitle")}
            cancelLabel={t("common.cancel")}
            variant="danger"
            error={error}
            loading={pending}
            confirmDisabled={!canConfirm}
            onConfirm={handleConfirm}
            onCancel={closeDialog}
          >
            <p className="mb-3">{t("account.deleteWarning")}</p>
            {appleStep.applies && (
              <p className="mb-3" data-testid="delete-account-apple-notice">
                {appleDeletionNotice("popup", i18n)}
              </p>
            )}
            <Label htmlFor={inputId} className="mb-1 block">
              {t("account.deleteTypeToConfirm", { word: ACCOUNT_DELETE_CONFIRMATION })}
            </Label>
            <Input
              id={inputId}
              inputSize="sm"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={confirmation}
              disabled={pending}
              onChange={(e) => setConfirmation(e.target.value)}
            />
          </ConfirmDialog>
        ) : (
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {t("account.deleteTitle")}
          </Button>
        )}
      </CardBody>
    </Card>
  );
}
