import type { Locale } from "@drafto/shared";

// The policy's dates, shared by both languages. Set LAST_UPDATED in the same PR as any change to
// the text, and make the change in both `policy-en.tsx` and `policy-pl.tsx`.
const EFFECTIVE = "2026-03-08";
const LAST_UPDATED = "2026-12-23";

function formatDate(isoDate: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "pl" ? "pl-PL" : "en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(isoDate));
}

export function policyDates(locale: Locale): { effective: string; lastUpdated: string } {
  return {
    effective: formatDate(EFFECTIVE, locale),
    lastUpdated: formatDate(LAST_UPDATED, locale),
  };
}
