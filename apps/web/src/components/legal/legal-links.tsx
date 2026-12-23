"use client";

import Link from "next/link";
import { useTranslation } from "@/hooks/use-translation";
import { cn } from "@/lib/cn";
import { LEGAL_PAGES } from "@/components/legal/legal-pages";
import { publicPath } from "@/lib/i18n/public-pages";

// The Privacy Policy and Support links on the signed-out pages. Google's OAuth brand
// verification needs the home page to link the privacy policy, and the store listings point
// reviewers at both pages.
export function LegalLinks({ className }: { className?: string }) {
  const { t, locale } = useTranslation();
  return (
    <nav aria-label={t("common.legalNav")} className={cn("flex justify-center gap-4", className)}>
      {LEGAL_PAGES.map(({ page, labelKey }) => (
        <Link key={page} href={publicPath(page, locale)} className="hover:text-fg hover:underline">
          {t(labelKey)}
        </Link>
      ))}
    </nav>
  );
}
