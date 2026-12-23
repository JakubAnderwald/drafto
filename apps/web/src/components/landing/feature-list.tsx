"use client";

import type { PlainMessageKey } from "@drafto/shared";
import { Card, CardBody } from "@/components/ui/card";
import { useTranslation } from "@/hooks/use-translation";

export interface LandingFeature {
  titleKey: PlainMessageKey;
  descriptionKey: PlainMessageKey;
}

// Keep each claim true on the platforms it names; docs/features/ describes what ships where.
export const LANDING_FEATURES: readonly LandingFeature[] = [
  { titleKey: "landing.notebooksTitle", descriptionKey: "landing.notebooks" },
  { titleKey: "landing.editorTitle", descriptionKey: "landing.editor" },
  { titleKey: "landing.syncTitle", descriptionKey: "landing.sync" },
  { titleKey: "landing.searchTitle", descriptionKey: "landing.search" },
  { titleKey: "landing.importTitle", descriptionKey: "landing.import" },
  { titleKey: "landing.claudeTitle", descriptionKey: "landing.claude" },
];

export function FeatureList({
  features = LANDING_FEATURES,
}: {
  features?: readonly LandingFeature[];
}) {
  const { t } = useTranslation();
  return (
    <section aria-labelledby="landing-features" className="mt-20">
      <h2 id="landing-features" className="text-fg text-center text-2xl font-semibold">
        {t("landing.features")}
      </h2>
      <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {features.map((feature) => (
          <li key={feature.titleKey}>
            <Card className="h-full">
              <CardBody className="p-6">
                <h3 className="text-fg font-semibold">{t(feature.titleKey)}</h3>
                <p className="text-fg-muted mt-2 text-sm leading-6">{t(feature.descriptionKey)}</p>
              </CardBody>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
