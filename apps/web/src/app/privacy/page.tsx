import type { Metadata } from "next";
import { PolicyEn } from "@/app/privacy/policy-en";
import { PolicyPl } from "@/app/privacy/policy-pl";
import { DocumentFrame } from "@/components/legal/document-frame";
import { publicPageMetadata } from "@/lib/i18n/public-page-metadata";
import { getLocale, getTranslator } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t, locale } = await getTranslator();
  return publicPageMetadata("privacy", locale, {
    title: t("privacy.pageTitle"),
    description: t("privacy.pageDescription"),
  });
}

// The text is one file per language, so a long document isn't in every page's catalogue. Change
// both: `legal-documents-parity.test.tsx` fails when their structure differs.
export default async function PrivacyPolicyPage() {
  return (
    <DocumentFrame>{(await getLocale()) === "pl" ? <PolicyPl /> : <PolicyEn />}</DocumentFrame>
  );
}
