import type { Metadata } from "next";
import { SupportEn } from "@/app/support/support-en";
import { SupportPl } from "@/app/support/support-pl";
import { DocumentFrame } from "@/components/legal/document-frame";
import { publicPageMetadata } from "@/lib/i18n/public-page-metadata";
import { getLocale, getTranslator } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t, locale } = await getTranslator();
  return publicPageMetadata("support", locale, {
    title: t("support.pageTitle"),
    description: t("support.pageDescription"),
  });
}

// The text is one file per language, so a long document isn't in every page's catalogue. Change
// both: `legal-documents-parity.test.tsx` fails when their structure differs.
export default async function SupportPage() {
  return (
    <DocumentFrame>{(await getLocale()) === "pl" ? <SupportPl /> : <SupportEn />}</DocumentFrame>
  );
}
