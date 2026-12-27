import { use } from "react";
import type { Dictionary } from "@blocknote/core/locales";
import type { Locale } from "@drafto/shared";
import { reportError } from "@/lib/report-error";

let polishDictionary: Promise<Dictionary | undefined> | undefined;

async function importPolishDictionary(): Promise<Dictionary | undefined> {
  try {
    const { pl } = await import("@blocknote/core/locales");
    return pl;
  } catch (err) {
    // An editor with English menus is better than no editor.
    reportError(err, "editor.dictionary", { level: "warning" });
    return undefined;
  }
}

/**
 * BlockNote's own texts (menus, toolbar, placeholders) in the user's language, or undefined for
 * its built-in English. BlockNote ships every language in one module, so it is only loaded for
 * readers who need it. The first editor suspends until it arrives, because an editor can't
 * change its dictionary once created. The promise is kept, so later editors don't suspend.
 */
export function useEditorDictionary(locale: Locale): Dictionary | undefined {
  if (locale !== "pl") return undefined;
  polishDictionary ??= importPolishDictionary();
  return use(polishDictionary);
}
