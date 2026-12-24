"use client";

import Link from "next/link";
import { SingleAddressLink } from "@/components/i18n/single-address-link";
import { buttonClassName } from "@/components/ui/button-styles";
import { StoreBadges } from "@/components/landing/store-badges";
import { useTranslation } from "@/hooks/use-translation";
import { publicPath } from "@/lib/i18n/public-pages";

export function LandingHero() {
  const { t, locale } = useTranslation();
  return (
    <header className="text-center">
      <h1 className="brand-wordmark text-5xl font-bold tracking-tight sm:text-6xl">Drafto</h1>
      <p className="text-fg mt-4 text-xl font-medium sm:text-2xl">{t("common.tagline")}</p>
      <p className="text-fg-muted mx-auto mt-6 max-w-xl text-lg leading-8">{t("landing.intro")}</p>
      <div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
        <Link
          href={publicPath("signup", locale)}
          className={buttonClassName({ size: "lg", className: "min-w-40" })}
        >
          {t("auth.signup")}
        </Link>
        <SingleAddressLink
          href="/login"
          className={buttonClassName({ variant: "secondary", size: "lg", className: "min-w-40" })}
        >
          {t("auth.login")}
        </SingleAddressLink>
      </div>
      <StoreBadges />
    </header>
  );
}
