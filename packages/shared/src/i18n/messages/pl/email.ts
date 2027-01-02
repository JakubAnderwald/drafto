import type { TranslationOf } from "../catalogue";
import type { email as source } from "../en/email";

export const email: TranslationOf<typeof source> = {
  "email.accountActiveSubject": "Twoje konto Drafto jest aktywne",
  "email.accountActiveTitle": "Konto jest aktywne 🎉",
  "email.greeting": "Cześć {name}!",
  "email.greetingNoName": "Cześć!",
  "email.accountActiveBody":
    "Twoje konto Drafto jest aktywne. Możesz się teraz zalogować i wrócić do swoich notatek.",
  "email.openDrafto": "Otwórz Drafto",
  "email.accountActiveApps":
    "Drafto działa w przeglądarce (drafto.eu), na iOS, Androidzie i macOS. Pobierz aplikację z App Store lub Google Play i zaloguj się na to samo konto.",
  "email.accountActiveTextBody":
    "Twoje konto Drafto jest aktywne. Zaloguj się i wróć do swoich notatek:",
  "email.accountActiveTextApps":
    "Drafto działa w przeglądarce, na iOS, Androidzie i macOS. Na każdej platformie zaloguj się na to samo konto.",
};
