import type { TranslationOf } from "../catalogue";
import type { errors as source } from "../en/errors";

export const errors: TranslationOf<typeof source> = {
  "errors.generic": "Coś poszło nie tak. Spróbuj ponownie.",
  "errors.pageTitle": "Coś poszło nie tak!",
  "errors.tryAgain": "Spróbuj ponownie",
  "errors.sessionExpired": "Twoja sesja wygasła. Zaloguj się ponownie.",
  "errors.fileTooLarge": "Plik przekracza limit {limit} MB",
  "errors.fileEmpty": "Plik jest pusty",
  "errors.fileMissing": "Nie znaleziono pliku na serwerze — przesyłanie mogło się nie udać",
  "errors.titleTooLong": "Tytuł może mieć najwyżej 255 znaków",
  "errors.noteNotFound": "Nie znaleziono notatki",
  "errors.notebookNotFound": "Nie znaleziono notatnika",
  "errors.exportNoNotes": "Wybrane notatniki nie zawierają notatek",
};
