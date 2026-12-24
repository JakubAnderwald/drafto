"use client";

import { useState } from "react";
import {
  describeAuthError,
  type AuthErrorLike,
  type AuthField,
  type AuthFieldErrors,
  type Translator,
} from "@drafto/shared";
import { useTranslation } from "@/hooks/use-translation";

export interface AuthFormErrors extends AuthFieldErrors {
  /** Shown in the form's banner, because it belongs under no field. */
  form?: string;
}

/** Says what went wrong, in the language it is given. */
export type DescribeErrors = (i18n: Translator) => AuthFormErrors;

/** An auth error in Drafto's words, under its field when it has one. */
export function authErrorCopy(error: AuthErrorLike): DescribeErrors {
  return (i18n) => {
    const { field, message } = describeAuthError(error, i18n);
    return { [field ?? "form"]: message };
  };
}

/** An auth error for the banner. English shows Supabase's own text, Polish has only Drafto's. */
export function authErrorText(error: AuthErrorLike & { message: string }): DescribeErrors {
  return (i18n) => ({
    form: i18n.locale === "en" ? error.message : describeAuthError(error, i18n).message,
  });
}

interface ShownErrors {
  describe: DescribeErrors;
  /** Fields edited since, whose error no longer applies. */
  edited: readonly AuthField[];
}

/**
 * The errors an auth form shows. It keeps what went wrong, not the finished text, so an error
 * already on screen follows the language switcher.
 */
export function useAuthFormErrors() {
  const i18n = useTranslation();
  const [shown, setShown] = useState<ShownErrors | null>(null);

  const errors: AuthFormErrors = shown ? shown.describe(i18n) : {};
  for (const field of shown?.edited ?? []) delete errors[field];

  return {
    errors,
    /** Replaces what is shown, and returns it so the form can focus the first field. */
    show(describe: DescribeErrors): AuthFormErrors {
      setShown({ describe, edited: [] });
      return describe(i18n);
    },
    clear: () => setShown(null),
    clearField: (field: AuthField) =>
      setShown((current) => current && { ...current, edited: [...current.edited, field] }),
  };
}
