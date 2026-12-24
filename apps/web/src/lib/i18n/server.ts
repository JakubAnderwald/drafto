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
import { requestLocale } from "@/lib/i18n/config";

const polishTranslator = createTranslator("pl", pl);

export function translatorFor(locale: Locale): Translator {
  return locale === "pl" ? polishTranslator : englishTranslator;
}

/** The current request's language, for server components and `generateMetadata`. */
export async function getLocale(): Promise<Locale> {
  return requestLocale(await headers());
}

/** Texts in the current request's language, for server components and `generateMetadata`. */
export async function getTranslator(): Promise<Translator> {
  return translatorFor(await getLocale());
}

/** What the browser needs beyond English, which is already in the client bundle. */
export function clientMessages(locale: Locale): Messages | undefined {
  return locale === "pl" ? pl : undefined;
}
