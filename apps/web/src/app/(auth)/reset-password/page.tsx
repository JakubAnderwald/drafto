"use client";

import { useState } from "react";
import { MIN_PASSWORD_LENGTH, describeAuthError } from "@drafto/shared";
import { createClient } from "@/lib/supabase/client";
import { enterApp } from "@/lib/auth/enter-app";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/hooks/use-translation";

export default function ResetPasswordPage() {
  const i18n = useTranslation();
  const { t } = i18n;
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError(t("auth.passwordsDontMatch"));
      return;
    }

    setLoading(true);

    const supabase = createClient();
    const { error: updateError } = await supabase.auth.updateUser({
      password,
    });

    if (updateError) {
      // English shows Supabase's own text; other languages have only Drafto's copy.
      const message =
        i18n.locale === "en" ? updateError.message : describeAuthError(updateError, i18n).message;
      setError(message);
      setLoading(false);
      return;
    }

    enterApp();
  }

  return (
    <>
      <h1 className="text-fg mb-6 text-center text-2xl font-bold">{t("auth.resetTitle")}</h1>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="password">{t("auth.newPassword")}</Label>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t("auth.passwordPlaceholder", { min: MIN_PASSWORD_LENGTH })}
            wrapperClassName="mt-1"
          />
        </div>

        <div>
          <Label htmlFor="confirmPassword">{t("auth.confirmPassword")}</Label>
          <PasswordInput
            id="confirmPassword"
            name="confirmPassword"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            wrapperClassName="mt-1"
          />
        </div>

        {error && (
          <div role="alert" className="text-error bg-error-bg rounded-md p-3 text-sm">
            {error}
          </div>
        )}

        <Button type="submit" loading={loading} className="w-full">
          {loading ? t("auth.resetting") : t("auth.resetPassword")}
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
