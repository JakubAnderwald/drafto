"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";
import type { Locale } from "@drafto/shared";
import { errors as en } from "@drafto/shared/i18n/messages/en/errors";
import { errors as pl } from "@drafto/shared/i18n/messages/pl/errors";
import { resolveLocale } from "@/lib/i18n/config";

// This page replaces the root layout, so it has no LanguageProvider and carries its own texts.
const COPY = { en, pl } as const satisfies Record<Locale, unknown>;

function browserLocale(): Locale {
  if (typeof document === "undefined") return "en";
  return resolveLocale({
    cookies: document.cookie,
    acceptLanguage: navigator.languages?.join(","),
  });
}

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  const locale = browserLocale();
  const copy = COPY[locale];

  return (
    // Server-rendered in English, because only the browser's cookies are readable here.
    <html lang={locale} suppressHydrationWarning>
      <body suppressHydrationWarning>
        <h2 suppressHydrationWarning>{copy["errors.pageTitle"]}</h2>
        <button type="button" onClick={() => reset()} suppressHydrationWarning>
          {copy["errors.tryAgain"]}
        </button>
      </body>
    </html>
  );
}
