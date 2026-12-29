import type { TranslationOf } from "../catalogue";
import type { account as source } from "../en/account";

export const account: TranslationOf<typeof source> = {
  "account.deleteTitle": "Usuń konto",
  "account.deleteWarning":
    "To trwale usunie Twoje konto Drafto oraz wszystkie notatniki, notatki i załączniki. Tego nie można cofnąć.",
  "account.deleteConfirmTitle": "Usunąć konto?",
  "account.deleteTypeToConfirm": "Wpisz {word}, aby potwierdzić",
  "account.appleSheet": "Logujesz się przez Apple, więc Apple poprosi Cię o potwierdzenie.",
  "account.applePopup":
    "Logujesz się przez Apple, więc Apple poprosi Cię o potwierdzenie w osobnym oknie.",
  "account.appleBrowser":
    "Logujesz się przez Apple, więc Apple poprosi Cię o potwierdzenie w przeglądarce.",
  "account.appleReason":
    "Dzięki temu Drafto przestanie korzystać z Twojego Apple ID. Jeśli anulujesz ten krok, konto i tak zostanie usunięte.",
  "account.deleteUnauthorized":
    "Twoja sesja wygasła. Wyloguj się, zaloguj ponownie i spróbuj jeszcze raz.",
  "account.deleteLastAdmin":
    "Nie ma innego administratora. Zanim usuniesz konto, nadaj te uprawnienia komuś innemu.",
  "account.deleteNetwork":
    "Nie udało się połączyć z Drafto. Sprawdź połączenie i spróbuj ponownie.",
  "account.deleteFailed": "Podczas usuwania konta coś poszło nie tak. Spróbuj ponownie.",
  "relay.title": "Wróć do Drafto",
  "relay.body":
    "Drafto otwiera się, aby dokończyć usuwanie konta. Jeśli się nie otworzy, użyj przycisku.",
  "relay.invalid":
    "Nie udało się odczytać odpowiedzi Apple. Wróć do Drafto i spróbuj ponownie usunąć konto.",
};
