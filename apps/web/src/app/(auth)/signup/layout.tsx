import type { Metadata } from "next";
import { publicPageMetadata } from "@/lib/i18n/public-page-metadata";
import { getTranslator } from "@/lib/i18n/server";

// The sign-up page is a client component, so its metadata lives here.
export async function generateMetadata(): Promise<Metadata> {
  const { t, locale } = await getTranslator();
  return {
    ...publicPageMetadata("signup", locale, {
      title: t("auth.signupPageTitle"),
      description: t("common.metaDescription"),
    }),
    robots: { index: true, follow: true },
  };
}

export default function SignupLayout({ children }: { children: React.ReactNode }) {
  return children;
}
