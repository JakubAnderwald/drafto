import Link from "next/link";
import { StepsCard } from "@/components/legal/steps-card";
import { publicPath } from "@/lib/i18n/public-pages";

const PRIVACY_PATH = publicPath("privacy", "pl");

/**
 * The account deletion page in Polish. `delete-en.tsx` is the same text in English. The mobile
 * and macOS apps are still in English (#1035, #1036), so their steps name the English labels too.
 */
export function DeleteAccountPl() {
  return (
    <main className="mx-auto max-w-2xl px-6 py-16 sm:py-24">
      <header>
        <h1 className="text-fg text-4xl font-bold tracking-tight">Usuwanie konta</h1>
        <p className="text-fg-muted mt-4 text-lg leading-8">
          Konto Drafto możesz trwale usunąć w każdej chwili, także bez zainstalowanej aplikacji.
        </p>
      </header>

      <div className="doc-prose mt-12">
        <section>
          <h2>Usuń konto w aplikacji</h2>
          <p>
            Do usunięcia konta potrzebne jest połączenie z internetem. Zanim cokolwiek zostanie
            usunięte, poprosimy Cię o wpisanie słowa <strong>DELETE</strong>. Usunięcie jest
            natychmiastowe i trwałe: nie można go cofnąć, a sesja od razu się kończy.
          </p>
          <p>
            Chcesz zachować kopię notatek? Wyeksportuj je w aplikacji w przeglądarce, zanim usuniesz
            konto.
          </p>

          <div className="mt-8 space-y-4">
            <StepsCard>
              <h3>Przeglądarka (drafto.eu)</h3>
              <ol>
                <li>
                  Zaloguj się na <a href="https://drafto.eu">drafto.eu</a>.
                </li>
                <li>
                  Otwórz menu aplikacji i wybierz <strong>Ustawienia</strong>.
                </li>
                <li>
                  W sekcji <strong>Usuń konto</strong> wybierz <strong>Usuń konto</strong>.
                </li>
                <li>
                  Wpisz <strong>DELETE</strong> i wybierz <strong>Usuń konto</strong>, aby
                  potwierdzić.
                </li>
              </ol>
            </StepsCard>

            <StepsCard>
              <h3>iPhone, iPad i Android</h3>
              <ol>
                <li>Otwórz aplikację Drafto i zaloguj się.</li>
                <li>
                  Przejdź do karty <strong>Ustawienia</strong> (Settings).
                </li>
                <li>
                  Stuknij <strong>Usuń konto</strong> (Delete account).
                </li>
                <li>
                  Wpisz <strong>DELETE</strong> i stuknij <strong>Usuń konto</strong> (Delete
                  account), aby potwierdzić.
                </li>
              </ol>
            </StepsCard>

            <StepsCard>
              <h3>Mac</h3>
              <ol>
                <li>Otwórz aplikację Drafto i zaloguj się.</li>
                <li>
                  Na dole paska bocznego kliknij menu <strong>⋯</strong> obok swojego adresu e-mail.
                </li>
                <li>
                  Wybierz <strong>Usuń konto</strong> (Delete account).
                </li>
                <li>
                  Wpisz <strong>DELETE</strong> i kliknij <strong>Usuń konto</strong> (Delete
                  account), aby potwierdzić.
                </li>
              </ol>
            </StepsCard>
          </div>
        </section>

        <section>
          <h2>Co zostanie usunięte</h2>
          <ul>
            <li>Twoje konto, w tym adres e-mail, język i dane logowania</li>
            <li>Wszystkie notatniki</li>
            <li>Wszystkie notatki, także te w koszu, wraz z historią zmian</li>
            <li>Wszystkie załączniki i przesłane pliki</li>
            <li>Twoje klucze API</li>
            <li>Zapis dni, w których korzystasz z Drafto (dni użycia)</li>
          </ul>
        </section>

        <section>
          <h2>Co może zostać zachowane</h2>
          <div>
            <p>
              Część danych znajduje się poza Twoim kontem i nie jest usuwana razem z nim: raporty o
              błędach w Sentry i logi żądań w Vercel, które te usługi usuwają po upływie własnych
              okresów przechowywania; e-maile, które z Tobą wymieniliśmy, oraz powiadomienia, które
              nasz administrator otrzymał o Twojej rejestracji lub prośbach o pomoc; a także
              zgłoszenia w GitHub utworzone na podstawie Twoich wiadomości. Aby usunąć te wiadomości
              lub zgłoszenia, napisz na support@drafto.eu. Każdy z tych przypadków opisuje{" "}
              <Link href={PRIVACY_PATH}>Polityka prywatności</Link>.
            </p>
            <p>
              Zanim usuniesz konto, wyloguj się z Drafto na pozostałych urządzeniach, aby usunąć z
              nich lokalne kopie. Jeśli konto jest już usunięte, odinstaluj na nich aplikację.
            </p>
          </div>
        </section>

        <section id="sign-in-with-apple">
          <h2>Jeśli logujesz się przez Apple</h2>
          <p>
            Na każdej platformie (w przeglądarce, na iPhonie i iPadzie, Androidzie i Macu) Apple
            prosi o potwierdzenie przed usunięciem konta: w aplikacji na iPhonie i iPadzie, w
            osobnym oknie w przeglądarce, a na Androidzie i Macu na stronie w przeglądarce. Drafto
            prosi potem Apple o zakończenie dostępu do Twojego Apple ID. Jeśli anulujesz ten krok,
            konto i tak zostanie usunięte.
          </p>
          <p>
            Na Macu Drafto czeka, gdy strona Apple jest otwarta w przeglądarce. Jeśli zamkniesz ją
            bez potwierdzenia, wybierz w Drafto <strong>Continue without Apple</strong> (kontynuuj
            bez Apple), aby mimo to usunąć konto, albo <strong>Cancel</strong> (anuluj), aby
            przerwać i zachować konto.
          </p>
          <p>
            Nie możemy zagwarantować, że dostęp Drafto zostanie zakończony. Jeśli anulujesz
            potwierdzenie Apple albo coś pójdzie nie tak z nim lub z prośbą Drafto do Apple, Drafto
            może nadal widnieć w Twoim Apple ID. Możesz je usunąć samodzielnie: na iPhonie lub
            iPadzie otwórz <strong>Ustawienia</strong>, stuknij swoje imię i nazwisko, a potem{" "}
            <strong>Logowanie i zabezpieczenia</strong> oraz{" "}
            <strong>Zaloguj się przez Apple</strong>, wybierz Drafto i przestań używać z nim Apple
            ID. Na dowolnym urządzeniu zaloguj się na{" "}
            <a href="https://account.apple.com">account.apple.com</a> i zrób to samo w sekcji{" "}
            <strong>Logowanie i zabezpieczenia</strong>.
          </p>
        </section>

        <section>
          <h2>Nie masz już aplikacji lub nie możesz się zalogować?</h2>
          <p>
            Napisz na <a href="mailto:support@drafto.eu">support@drafto.eu</a> z adresu e-mail, na
            który założono konto, i poproś o jego usunięcie. Potwierdzimy prośbę, odpisując na ten
            adres, i usuniemy konto w ciągu 30 dni.
          </p>
        </section>
      </div>

      <footer className="border-border-strong text-fg-muted mt-20 flex flex-wrap gap-x-6 gap-y-2 border-t pt-8 text-sm">
        <Link href={PRIVACY_PATH} className="hover:text-fg hover:underline">
          Polityka prywatności
        </Link>
        <Link href={publicPath("support", "pl")} className="hover:text-fg hover:underline">
          Pomoc
        </Link>
      </footer>
    </main>
  );
}
