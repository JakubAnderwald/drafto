"use client";

import { Suspense, useRef, useState } from "react";
import { hasFieldErrors, validateCredentials } from "@drafto/shared";
import { createClient } from "@/lib/supabase/client";
import { enterApp } from "@/lib/auth/enter-app";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { AccountDeletedNotice } from "@/components/auth/account-deleted-notice";
import { AuthCallbackErrorNotice } from "@/components/auth/auth-callback-error-notice";
import { EmailConfirmedNotice } from "@/components/auth/email-confirmed-notice";
import { FieldError } from "@/components/auth/field-error";
import {
  authErrorCopy,
  useAuthFormErrors,
  type AuthFormErrors,
} from "@/hooks/use-auth-form-errors";
import { useTranslation } from "@/hooks/use-translation";
import { publicPath } from "@/lib/i18n/public-pages";

export default function LoginPage() {
  const i18n = useTranslation();
  const { t } = i18n;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { errors, show, clear, clearField } = useAuthFormErrors();
  const [loading, setLoading] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  function focusFirst(errors: AuthFormErrors) {
    if (errors.email) emailRef.current?.focus();
    else if (errors.password) passwordRef.current?.focus();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    clear();
    setAttempted(true);

    // The form is `noValidate`: this check reports both fields at once, in Drafto's words, and a
    // malformed address never reaches Supabase (PrimeTestLab 11035 M-02).
    const validation = show((lang) => validateCredentials({ email, password }, "login", lang));
    focusFirst(validation);
    if (hasFieldErrors(validation)) return;

    setLoading(true);

    const supabase = createClient();
    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });

    if (signInError) {
      focusFirst(show(authErrorCopy(signInError)));
      setLoading(false);
      return;
    }

    enterApp();
  }

  return (
    <>
      <h1 className="text-fg mb-6 text-center text-2xl font-bold">{t("auth.loginTitle")}</h1>

      <Suspense fallback={null}>
        <AccountDeletedNotice />
        <EmailConfirmedNotice />
        <AuthCallbackErrorNotice hidden={attempted} />
      </Suspense>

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
              clearField("email");
            }}
            placeholder={t("auth.emailPlaceholder")}
            className="mt-1"
            error={Boolean(errors.email)}
            aria-invalid={errors.email ? true : undefined}
            aria-describedby={errors.email ? "login-email-error" : undefined}
          />
          <FieldError id="login-email-error" message={errors.email} />
        </div>

        <div>
          <Label htmlFor="password">{t("auth.password")}</Label>
          <PasswordInput
            ref={passwordRef}
            id="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clearField("password");
            }}
            wrapperClassName="mt-1"
            error={Boolean(errors.password)}
            aria-invalid={errors.password ? true : undefined}
            aria-describedby={errors.password ? "login-password-error" : undefined}
          />
          <FieldError id="login-password-error" message={errors.password} />
        </div>

        {errors.form && (
          <div role="alert" className="text-error bg-error-bg rounded-md p-3 text-sm">
            {errors.form}
          </div>
        )}

        <Button type="submit" loading={loading} className="w-full">
          {loading ? t("auth.loggingIn") : t("auth.login")}
        </Button>
      </form>

      <OAuthButtons />

      <div className="text-fg-muted mt-4 text-center text-sm">
        <p>
          {t("auth.noAccount")}{" "}
          <Link
            href={publicPath("signup", i18n.locale)}
            className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
          >
            {t("auth.signup")}
          </Link>
        </p>
        <p className="mt-2">
          <Link
            href="/forgot-password"
            className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
          >
            {t("auth.forgotLink")}
          </Link>
        </p>
      </div>
    </>
  );
}
