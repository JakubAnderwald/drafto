import type { MessageKey } from "@drafto/shared";
import type { PublicPageId } from "@/lib/i18n/public-pages";

// The public legal pages every web link list points at: LegalLinks on the signed-out pages and
// the About card in Settings. `publicPath` gives each one's address in the user's language, a
// relative path, so a preview links its own copy of each page.
export const LEGAL_PAGES = [
  { page: "privacy", labelKey: "common.privacyPolicy" },
  { page: "support", labelKey: "common.support" },
] as const satisfies readonly { page: PublicPageId; labelKey: MessageKey }[];
