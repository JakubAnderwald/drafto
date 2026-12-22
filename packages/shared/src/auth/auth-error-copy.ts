import { en } from "../i18n/messages/en";
import { englishTranslator, type Translator } from "../i18n/translator";
import type { AuthField } from "./credentials";

export const INVALID_CREDENTIALS_MESSAGE = en["auth.invalidCredentials"];
export const USER_ALREADY_EXISTS_MESSAGE = en["auth.userExists"];
export const EMAIL_NOT_CONFIRMED_MESSAGE = en["auth.emailNotConfirmed"];
export const AUTH_RATE_LIMITED_MESSAGE = en["auth.rateLimited"];
export const WEAK_PASSWORD_MESSAGE = en["auth.weakPassword"];
export const AUTH_GENERIC_ERROR_MESSAGE = en["errors.generic"];

/** The parts of a Supabase `AuthError` (or any error) the copy depends on. */
export interface AuthErrorLike {
  message?: string;
  code?: string;
  status?: number;
}

/**
 * What a form shows for an auth error: the text, and the field it belongs under. Without a
 * `field`, the form shows it in its top banner.
 */
export interface AuthErrorCopy {
  message: string;
  field?: AuthField;
}

const RATE_LIMIT_CODES = new Set([
  "over_email_send_rate_limit",
  "over_request_rate_limit",
  "over_sms_send_rate_limit",
]);

/**
 * Whether a `validation_failed` message is about the email address ("Password recovery requires
 * an email", "To signup, please provide your email"), not about a phone number or the request
 * itself.
 */
function isAboutEmail(message: string): boolean {
  return /\bemail\b/.test(message) && !/\bphone\b/.test(message);
}

/**
 * Turns a Supabase Auth error into words a user can act on (PrimeTestLab 11035 M-02). Matches the
 * stable `code` first and the message second, because older GoTrue versions and some proxies send
 * only the message. An unknown error keeps its own message, so nothing is hidden; the result is
 * never empty.
 */
export function describeAuthError(
  error: AuthErrorLike | null | undefined,
  i18n: Translator = englishTranslator,
): AuthErrorCopy {
  const raw = error?.message?.trim() ?? "";
  // Supabase only writes English, so its own text is shown to English readers alone.
  const shown = i18n.locale === "en" ? raw : "";
  const message = raw.toLowerCase();
  const code = error?.code ?? "";

  if (RATE_LIMIT_CODES.has(code) || error?.status === 429 || message.includes("rate limit")) {
    return { message: i18n.t("auth.rateLimited") };
  }

  if (
    code === "email_address_invalid" ||
    message.includes("unable to validate email address") ||
    message.includes("invalid format") ||
    (code === "validation_failed" && isAboutEmail(message))
  ) {
    return { message: i18n.t("auth.emailInvalid"), field: "email" };
  }

  // GoTrue also sends `validation_failed` for a missing password ("Signup requires a valid
  // password") and for malformed requests (PKCE parameters, flow state). Only the password ones
  // belong under a field; the rest keep their own message in the banner.
  if (code === "validation_failed") {
    if (message.includes("password")) {
      return { message: shown || i18n.t("auth.weakPassword"), field: "password" };
    }
    return { message: shown || i18n.t("errors.generic") };
  }

  if (code === "invalid_credentials" || message.includes("invalid login credentials")) {
    return { message: i18n.t("auth.invalidCredentials") };
  }

  // Before the weak-password check, whose pattern also matches this error's text.
  if (code === "same_password") {
    return { message: shown || i18n.t("auth.samePassword"), field: "password" };
  }

  if (code === "weak_password" || /password should (?:be|contain)/.test(message)) {
    const minLength = /at least (\d+) characters/.exec(message)?.[1];
    if (minLength) {
      return { message: i18n.t("auth.passwordTooShort", { min: minLength }), field: "password" };
    }
    return { message: shown || i18n.t("auth.weakPassword"), field: "password" };
  }

  if (
    code === "user_already_exists" ||
    code === "email_exists" ||
    message.includes("user already registered")
  ) {
    return { message: i18n.t("auth.userExists") };
  }

  if (code === "email_not_confirmed" || message.includes("email not confirmed")) {
    return { message: i18n.t("auth.emailNotConfirmed") };
  }

  return { message: shown || i18n.t("errors.generic") };
}
