import type { Metadata } from "next";
import { getTranslator } from "@/lib/i18n/server";

// The sign-up page is a client component, so its metadata lives here.
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslator();
  return {
    title: t("auth.signupPageTitle"),
    alternates: { canonical: "/signup" },
    robots: { index: true, follow: true },
  };
}

export default function SignupLayout({ children }: { children: React.ReactNode }) {
  return children;
}
