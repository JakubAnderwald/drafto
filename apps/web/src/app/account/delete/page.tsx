import type { Metadata } from "next";
import { DeleteAccountEn } from "@/app/account/delete/delete-en";
import { DeleteAccountPl } from "@/app/account/delete/delete-pl";
import { DocumentFrame } from "@/components/legal/document-frame";
import { publicPageMetadata } from "@/lib/i18n/public-page-metadata";
import { getLocale, getTranslator } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t, locale } = await getTranslator();
  return publicPageMetadata("accountDelete", locale, {
    title: t("accountDelete.pageTitle"),
    description: t("accountDelete.pageDescription"),
  });
}

// The text is one file per language, so a long document isn't in every page's catalogue. Change
// both: `legal-documents-parity.test.tsx` fails when their structure differs.
export default async function DeleteAccountInfoPage() {
  return (
    <DocumentFrame>
      {(await getLocale()) === "pl" ? <DeleteAccountPl /> : <DeleteAccountEn />}
    </DocumentFrame>
  );
}
