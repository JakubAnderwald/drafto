"use client";

import { useRef, useState } from "react";
import { describeAuthError, validateEmailField } from "@drafto/shared";
import { createClient } from "@/lib/supabase/client";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError } from "@/components/auth/field-error";
import { Message } from "@/components/i18n/message";
import { useTranslation } from "@/hooks/use-translation";

export default function ForgotPasswordPage() {
  const i18n = useTranslation();
  const { t } = i18n;
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [success, setSuccess] = useState(false);
  const [loading, setLoading] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  function showEmailError(message: string) {
    setEmailError(message);
    emailRef.current?.focus();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    // An empty or malformed address is refused here, under the field (PrimeTestLab 11035 M-02).
    const invalid = validateEmailField(email, i18n);
    if (invalid) {
      showEmailError(invalid);
      return;
    }

    setLoading(true);

    try {
      const supabase = createClient();
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/auth/callback?next=/reset-password`,
      });

      if (resetError) {
        const copy = describeAuthError(resetError, i18n);
        if (copy.field === "email") showEmailError(copy.message);
        else setError(copy.message);
        return;
      }

      setSuccess(true);
    } catch (err) {
      const failed = t("auth.resetLinkFailed");
      setError(i18n.locale === "en" && err instanceof Error ? err.message : failed);
    } finally {
      setLoading(false);
    }
  }

  if (success) {
    return (
      <div className="text-center">
        <h1 className="text-fg mb-4 text-2xl font-bold">{t("auth.checkEmailTitle")}</h1>
        <p className="text-fg-muted mb-6">
          <Message
            id="auth.resetLinkSent"
            values={{ email: <strong className="text-fg">{email.trim()}</strong> }}
          />
        </p>
        <Link
          href="/login"
          className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
        >
          {t("auth.backToLogin")}
        </Link>
      </div>
    );
  }

  return (
    <>
      <h1 className="text-fg mb-6 text-center text-2xl font-bold">{t("auth.forgotTitle")}</h1>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <Label htmlFor="email">{t("auth.email")}</Label>
          <Input
            ref={emailRef}
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setEmailError(undefined);
            }}
            placeholder={t("auth.emailPlaceholder")}
            className="mt-1"
            error={Boolean(emailError)}
            aria-invalid={emailError ? true : undefined}
            aria-describedby={emailError ? "forgot-password-email-error" : undefined}
          />
          <FieldError id="forgot-password-email-error" message={emailError} />
        </div>

        {error && (
          <div role="alert" className="text-error bg-error-bg rounded-md p-3 text-sm">
            {error}
          </div>
        )}

        <Button type="submit" loading={loading} className="w-full">
          {loading ? t("auth.sending") : t("auth.sendResetLink")}
        </Button>
      </form>

      <p className="text-fg-muted mt-4 text-center text-sm">
        <Link
          href="/login"
          className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
        >
          {t("auth.backToLogin")}
        </Link>
      </p>
    </>
  );
}
