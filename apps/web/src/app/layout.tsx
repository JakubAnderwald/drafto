import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import { LanguageProvider } from "@/components/i18n/language-provider";
import { ThemeSync } from "@/components/layout/theme-sync";
import { languagePreference } from "@/lib/i18n/config";
import { clientMessages, getTranslator, requestLocale } from "@/lib/i18n/server";
import { PostHogProvider } from "@/lib/posthog/provider";
import { NONCE_HEADER } from "@/lib/security/content-security-policy";
import { SITE_URL } from "@/lib/site";
import { buildThemeBootstrapScript } from "@/lib/theme/theme-chrome";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslator();
  return {
    // Resolves the relative `alternates.canonical` paths that pages declare.
    metadataBase: new URL(SITE_URL),
    title: "Drafto",
    description: t("common.metaDescription"),
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The per-request nonce `middleware.ts` forwards (ADR-0069). The CSP blocks an inline script
  // without it. Reading headers renders every page per request: a page prerendered at build
  // time would have no nonce on its scripts.
  const requestHeaders = await headers();
  const nonce = requestHeaders.get(NONCE_HEADER) ?? undefined;
  const locale = requestLocale(requestHeaders);

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/* Sets the `dark` class and adds the `theme-color` meta before first paint (#865). */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: buildThemeBootstrapScript() }} />
      </head>
      <body className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
        <ThemeSync />
        <LanguageProvider
          locale={locale}
          messages={clientMessages(locale)}
          preference={languagePreference(requestHeaders.get("cookie"))}
        >
          <PostHogProvider>{children}</PostHogProvider>
        </LanguageProvider>
      </body>
    </html>
  );
}
