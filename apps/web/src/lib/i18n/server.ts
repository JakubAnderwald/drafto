import "server-only";
import { headers } from "next/headers";
import {
  createTranslator,
  englishTranslator,
  type Locale,
  type Messages,
  type Translator,
} from "@drafto/shared";
import { pl } from "@drafto/shared/i18n/messages/pl/index";
import { resolveLocale } from "@/lib/i18n/config";

const polishTranslator = createTranslator("pl", pl);

/** The language of a request, from its headers. Route handlers pass their own request's. */
export function requestLocale(requestHeaders: Headers): Locale {
  return resolveLocale({
    cookies: requestHeaders.get("cookie"),
    acceptLanguage: requestHeaders.get("accept-language"),
  });
}

export function translatorFor(locale: Locale): Translator {
  return locale === "pl" ? polishTranslator : englishTranslator;
}

/** Texts in the current request's language, for server components and `generateMetadata`. */
export async function getTranslator(): Promise<Translator> {
  return translatorFor(requestLocale(await headers()));
}

/** What the browser needs beyond English, which is already in the client bundle. */
export function clientMessages(locale: Locale): Messages | undefined {
  return locale === "pl" ? pl : undefined;
}
