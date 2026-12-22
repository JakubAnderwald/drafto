import type { TranslationOf } from "../catalogue";
import type { editor as source } from "../en/editor";

export const editor: TranslationOf<typeof source> = {
  "editor.titleLabel": "Tytuł notatki",
  "editor.created": "Utworzono {time}",
  "editor.modified": "Zmieniono {time}",
  "editor.statusSaving": "Zapisywanie",
  "editor.statusSaved": "Zapisano",
  "editor.statusError": "Błąd",
  "editor.deletedElsewhere": "Ta notatka została trwale usunięta na innym urządzeniu.",
  "editor.trashedElsewhere":
    "Ta notatka została przeniesiona do kosza na innym urządzeniu. Twoje zmiany nadal się w niej zapisują — przywróć ją z kosza, aby dalej nad nią pracować.",
  "editor.changedElsewhere":
    "Ta notatka została zmieniona na innym urządzeniu. Twoje niezapisane zmiany nadal tu są.",
  "editor.discardMine": "Odrzuć moje",
  "editor.keepMine": "Zostaw moje",
  "editor.uploadFailed": "Nie udało się przesłać pliku",
  "editor.dismissError": "Zamknij komunikat o błędzie",
};
