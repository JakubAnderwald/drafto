"use client";

import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useRouter } from "next/navigation";
import { MIN_PASSWORD_LENGTH, hasFieldErrors, validateCredentials } from "@drafto/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { FieldError } from "@/components/auth/field-error";
import { SingleAddressLink } from "@/components/i18n/single-address-link";
import {
  authErrorCopy,
  useAuthFormErrors,
  type AuthFormErrors,
} from "@/hooks/use-auth-form-errors";
import { useTranslation } from "@/hooks/use-translation";
import { savedLanguageData } from "@/lib/i18n/saved-language";

export default function SignupPage() {
  const i18n = useTranslation();
  const { t } = i18n;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { errors, show, clear, clearField } = useAuthFormErrors();
  const [loading, setLoading] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  function focusFirst(errors: AuthFormErrors) {
    if (errors.email) emailRef.current?.focus();
    else if (errors.password) passwordRef.current?.focus();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    clear();

    // The form is `noValidate`, so this check runs instead of the browser's own: it reports both
    // fields at once, in Drafto's words, and a malformed address never reaches Supabase
    // (PrimeTestLab 11035 M-02).
    const validation = show((lang) => validateCredentials({ email, password }, "signup", lang));
    focusFirst(validation);
    if (hasFieldErrors(validation)) return;

    const trimmedEmail = email.trim();
    setLoading(true);

    try {
      const supabase = createClient();
      const { data, error: signUpError } = await supabase.auth.signUp({
        email: trimmedEmail,
        password,
        options: {
          // Same browser: the callback exchanges the PKCE code and signs the user in. Another
          // browser has no verifier, so the callback sends them to login with an error notice
          // (the address is confirmed either way).
          emailRedirectTo: `${window.location.origin}/auth/callback`,
          // The confirmation email and every later one arrive in this language.
          data: savedLanguageData(i18n.locale),
        },
      });

      if (signUpError) {
        focusFirst(show(authErrorCopy(signUpError)));
        return;
      }

      // With email confirmation on there is no session yet, so say what happens next instead.
      if (!data.session) {
        setSentTo(trimmedEmail);
        return;
      }

      // A new account is active from the start (ADR 0094), so it goes straight to the app.
      router.push("/");
    } finally {
      setLoading(false);
    }
  }

  if (sentTo) {
    return (
      <div className="text-center" data-testid="signup-check-email">
        <h1 className="text-fg mb-4 text-2xl font-bold">{t("auth.checkEmailTitle")}</h1>
        <p className="text-fg mb-2 font-semibold break-all">{sentTo}</p>
        <p className="text-fg-muted mb-6">{t("auth.signupConfirmationSent")}</p>
        <SingleAddressLink
          href="/login"
          className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
        >
          {t("auth.backToLogin")}
        </SingleAddressLink>
      </div>
    );
  }

  return (
    <>
      <h1 className="text-fg mb-6 text-center text-2xl font-bold">{t("auth.signupTitle")}</h1>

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
            aria-describedby={errors.email ? "signup-email-error" : undefined}
          />
          <FieldError id="signup-email-error" message={errors.email} />
        </div>

        <div>
          <Label htmlFor="password">{t("auth.password")}</Label>
          <PasswordInput
            ref={passwordRef}
            id="password"
            name="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clearField("password");
            }}
            placeholder={t("auth.passwordPlaceholder", { min: MIN_PASSWORD_LENGTH })}
            wrapperClassName="mt-1"
            error={Boolean(errors.password)}
            aria-invalid={errors.password ? true : undefined}
            aria-describedby={errors.password ? "signup-password-error" : undefined}
          />
          <FieldError id="signup-password-error" message={errors.password} />
        </div>

        {errors.form && (
          <div role="alert" className="text-error bg-error-bg rounded-md p-3 text-sm">
            {errors.form}
          </div>
        )}

        <Button type="submit" loading={loading} className="w-full">
          {loading ? t("auth.signingUp") : t("auth.signup")}
        </Button>
      </form>

      <OAuthButtons />

      <p className="text-fg-muted mt-4 text-center text-sm">
        {t("auth.haveAccount")}{" "}
        <SingleAddressLink
          href="/login"
          className="ui-link transition-colors duration-[var(--transition-fast)] hover:underline"
        >
          {t("auth.login")}
        </SingleAddressLink>
      </p>
    </>
  );
}
