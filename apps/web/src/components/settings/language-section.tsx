"use client";

import type { LanguagePreference } from "@drafto/shared";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useLanguagePreference } from "@/hooks/use-language-preference";
import { useTranslation } from "@/hooks/use-translation";

export interface LanguageSectionProps {
  className?: string;
}

/** The settings card that picks the language. Each language is named in itself. */
export function LanguageSection({ className }: Readonly<LanguageSectionProps>) {
  const { t } = useTranslation();
  const { preference, setPreference } = useLanguagePreference();
  const options: SegmentedControlOption<LanguagePreference>[] = [
    { value: "system", label: t("settings.languageSystem") },
    { value: "en", label: "English" },
    { value: "pl", label: "Polski" },
  ];

  return (
    <Card className={className} data-testid="language-section">
      <CardHeader>
        <h2 className="text-fg text-lg font-semibold">{t("settings.language")}</h2>
        <p className="text-fg-muted text-sm">{t("settings.languageHint")}</p>
      </CardHeader>
      <CardBody>
        <SegmentedControl
          label={t("settings.language")}
          name="language"
          options={options}
          value={preference}
          onChange={setPreference}
        />
      </CardBody>
    </Card>
  );
}
