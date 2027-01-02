"use client";

import { useState } from "react";
import { MIN_PASSWORD_LENGTH } from "@drafto/shared";
import { createClient } from "@/lib/supabase/client";
import { enterApp } from "@/lib/auth/enter-app";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { authErrorText, useAuthFormErrors } from "@/hooks/use-auth-form-errors";
import { useTranslation } from "@/hooks/use-translation";

export default function ResetPasswordPage() {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const { errors, show, clear } = useAuthFormErrors();
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    clear();

    if (password !== confirmPassword) {
      show((lang) => ({ form: lang.t("auth.passwordsDontMatch") }));
      return;
    }

    setLoading(true);

    const supabase = createClient();
    const { error: updateError } = await supabase.auth.updateUser({
      password,
    });

    if (updateError) {
      show(authErrorText(updateError));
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

        {errors.form && (
          <div role="alert" className="text-error bg-error-bg rounded-md p-3 text-sm">
            {errors.form}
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
