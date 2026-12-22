"use client";

import { useTranslation } from "@/hooks/use-translation";

/** The line under the wordmark on every auth page. */
export function AuthTagline() {
  const { t } = useTranslation();
  return <p className="text-fg-muted mt-1 text-sm">{t("common.tagline")}</p>;
}

/** What Drafto is, in the auth pages' footer. */
export function AuthAbout() {
  const { t } = useTranslation();
  return <p>{t("common.about")}</p>;
}
