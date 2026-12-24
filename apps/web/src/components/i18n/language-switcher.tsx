"use client";

import type { MouseEvent } from "react";
import { usePathname } from "next/navigation";
import type { Locale } from "@drafto/shared";
import { FlagIcon } from "@/components/i18n/flag-icon";
import { buttonClassName } from "@/components/ui/button-styles";
import { useLanguagePreference } from "@/hooks/use-language-preference";
import { useTranslation } from "@/hooks/use-translation";
import { storeLanguageCookie } from "@/lib/i18n/language-cookie";
import { publicPageRenderedAt, publicPath } from "@/lib/i18n/public-pages";
import { hasSessionCookie, saveLanguage } from "@/lib/i18n/save-language";

/** Each language is named in itself, so its speakers recognise it. */
const LANGUAGE_NAMES: Record<Locale, string> = { en: "English", pl: "Polski" };

const OTHER_LOCALE: Record<Locale, Locale> = { en: "pl", pl: "en" };

const switcherClassName = buttonClassName({ variant: "ghost", size: "sm", className: "gap-2" });

// How long a click waits for the account to be saved. The page's language doesn't depend on it.
const SAVE_WAIT_MS = 1000;

// A click that opens the link somewhere else, so this page must stay.
function opensElsewhere(event: MouseEvent): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * Switches a signed-out page to the other language and remembers the choice. A public page has an
 * address per language, so there it is a link to the other version. It loads the document anew:
 * the root layout, which holds the language, isn't rendered again on in-app navigation. Any other
 * page keeps its address and refreshes in place, so a half-filled form stays.
 */
export function LanguageSwitcher() {
  const { locale } = useTranslation();
  const { setPreference } = useLanguagePreference();
  const page = publicPageRenderedAt(usePathname() ?? "");
  const other = OTHER_LOCALE[locale];
  const label = (
    <>
      <FlagIcon locale={other} />
      {LANGUAGE_NAMES[other]}
    </>
  );

  if (!page) {
    return (
      <button
        type="button"
        lang={other}
        onClick={() => setPreference(other)}
        className={switcherClassName}
        data-testid="language-switcher"
      >
        {label}
      </button>
    );
  }

  const href = publicPath(page, other);

  function handleClick(event: MouseEvent) {
    storeLanguageCookie(other);
    if (!hasSessionCookie()) return;
    // Signed in: give the account a moment to be saved, because leaving cuts the request off.
    const saved = saveLanguage(other);
    if (opensElsewhere(event)) return;
    event.preventDefault();
    const waited = new Promise<void>((resolve) => setTimeout(resolve, SAVE_WAIT_MS));
    void Promise.race([saved, waited]).then(() => window.location.assign(href));
  }

  return (
    <a
      href={href}
      hrefLang={other}
      lang={other}
      onClick={handleClick}
      className={switcherClassName}
      data-testid="language-switcher"
    >
      {label}
    </a>
  );
}
