import type { TranslationOf } from "../catalogue";
import type { common as source } from "../en/common";

export const common: TranslationOf<typeof source> = {
  "common.tagline": "Twoje notatki, pięknie uporządkowane",
  "common.about":
    "Drafto to aplikacja do notatek na przeglądarkę, iPhone’a, iPada, Androida i Maca.",
  "common.cancel": "Anuluj",
  "common.confirm": "Potwierdź",
  "common.dismiss": "Zamknij",
  "common.close": "Zamknij",
  "common.loading": "Wczytywanie",
  "common.loadingEllipsis": "Wczytywanie...",
  "common.metaDescription": "Twoje notatki, uporządkowane.",
  "common.legalNav": "Informacje prawne",
  "common.privacyPolicy": "Polityka prywatności",
  "common.support": "Pomoc",
  "common.signOutTitle": "Wylogować się?",
  "common.signOut": "Wyloguj się",
  "common.signOutAnyway": "Wyloguj się mimo to",
  "common.signOutSynced":
    "Wszystko jest zsynchronizowane. Notatki będą tu, gdy zalogujesz się ponownie.",
  "common.signOutUnknown": "Zmiany, które nie zostały jeszcze zsynchronizowane, przepadną.",
  "common.unsyncedLoss": {
    one: "1 zmiana nie została zsynchronizowana i przepadnie.",
    few: "{count} zmiany nie zostały zsynchronizowane i przepadną.",
    many: "{count} zmian nie zostało zsynchronizowanych i przepadnie.",
    other: "{count} zmiany nie zostało zsynchronizowane i przepadnie.",
  },
  "theme.system": "Motyw systemowy ({resolved})",
  "theme.resolvedLight": "jasny",
  "theme.resolvedDark": "ciemny",
  "theme.light": "Tryb jasny",
  "theme.dark": "Tryb ciemny",
  "time.justNow": "przed chwilą",
  "time.minutesAgo": {
    one: "{count} min temu",
    few: "{count} min temu",
    many: "{count} min temu",
    other: "{count} min temu",
  },
  "time.hoursAgo": {
    one: "{count} godz. temu",
    few: "{count} godz. temu",
    many: "{count} godz. temu",
    other: "{count} godz. temu",
  },
  "time.daysAgo": {
    one: "{count} dzień temu",
    few: "{count} dni temu",
    many: "{count} dni temu",
    other: "{count} dnia temu",
  },
};
