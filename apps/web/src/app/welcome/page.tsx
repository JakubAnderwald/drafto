import type { Metadata } from "next";
import { FeatureList } from "@/components/landing/feature-list";
import { LandingHero } from "@/components/landing/landing-hero";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { LegalLinks } from "@/components/legal/legal-links";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { publicPageMetadata } from "@/lib/i18n/public-page-metadata";
import { getTranslator } from "@/lib/i18n/server";

// The public home page. Middleware rewrites signed-out `/` and everyone's `/pl` here and sends
// direct visits to /welcome back to `/`, so this page only ever answers at those two addresses.
export async function generateMetadata(): Promise<Metadata> {
  const { t, locale } = await getTranslator();
  return publicPageMetadata("home", locale, {
    title: t("landing.pageTitle"),
    description: t("landing.pageDescription"),
  });
}

export default function WelcomePage() {
  return (
    <div className="brand-backdrop relative flex min-h-screen flex-col">
      <div className="absolute top-4 right-4 flex items-center gap-2">
        <LanguageSwitcher />
        <ThemeToggle />
      </div>
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-20 sm:py-28">
        <LandingHero />
        <FeatureList />
      </main>
      <footer className="text-fg-muted px-6 pb-10 text-center text-sm">
        <LegalLinks />
      </footer>
    </div>
  );
}
