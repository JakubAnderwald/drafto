import type { Metadata } from "next";
import { getTranslator } from "@/lib/i18n/server";

// The login page is a client component, so its metadata lives here. It keeps the auth group's
// `noindex, follow` and declares no canonical: the bare form is too thin to stand apart from the
// landing page, and Google kept folding it into `/` (ADR-0059).
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslator();
  return {
    title: t("auth.loginPageTitle"),
  };
}

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
