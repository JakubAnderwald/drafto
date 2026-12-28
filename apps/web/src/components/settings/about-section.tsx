"use client";

import Link from "next/link";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { LEGAL_PAGES } from "@/components/legal/legal-pages";
import { useTranslation } from "@/hooks/use-translation";
import { publicPath } from "@/lib/i18n/public-pages";

export interface AboutSectionProps {
  // Short commit SHA of the running build; the build line is left out when it's unknown.
  buildCommit?: string | null;
  className?: string;
}

/**
 * The Settings page's last card (PrimeTestLab 11035 S-01): links to the privacy policy and the
 * support page (the same `LEGAL_PAGES` as the signed-out `LegalLinks`), and which build is
 * running. The links stay on the current origin, so a preview links its own copy of the pages;
 * mobile links drafto.eu (`PRIVACY_POLICY_URL`, `SUPPORT_URL`).
 */
export function AboutSection({ buildCommit, className }: Readonly<AboutSectionProps>) {
  const { t, locale } = useTranslation();
  return (
    <Card className={className} data-testid="about-section">
      <CardHeader>
        <h2 className="text-fg text-lg font-semibold">{t("settings.about")}</h2>
      </CardHeader>
      <CardBody>
        <ul className="flex flex-col gap-2 text-sm">
          {LEGAL_PAGES.map(({ page, labelKey }) => (
            <li key={page}>
              <Link
                href={publicPath(page, locale)}
                className="doc-link"
                data-testid={`about-${page}`}
              >
                {t(labelKey)}
              </Link>
            </li>
          ))}
        </ul>
        {/* Which deployment is running, so a preview tester can match it to the commit under test */}
        {buildCommit && (
          <p data-testid="build-commit" className="text-fg-muted mt-4 font-mono text-xs">
            {t("settings.build", { commit: buildCommit })}
          </p>
        )}
      </CardBody>
    </Card>
  );
}
