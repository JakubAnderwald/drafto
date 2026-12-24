import Link from "next/link";
import { Card, CardBody } from "@/components/ui/card";
import { publicPath } from "@/lib/i18n/public-pages";

const PRIVACY_PATH = publicPath("privacy", "pl");
const DELETE_ACCOUNT_PATH = publicPath("accountDelete", "pl");

/** The support page in Polish. `support-en.tsx` is the same text in English. */
export function SupportPl() {
  return (
    <main className="mx-auto max-w-2xl px-6 py-16 sm:py-24">
      <header>
        <h1 className="text-fg text-4xl font-bold tracking-tight">Pomoc</h1>
        <p className="text-fg-muted mt-4 text-lg leading-8">
          Pomoc dotycząca Drafto w przeglądarce, na iPhonie, iPadzie, Androidzie i Macu.
        </p>
      </header>

      <Card className="mt-12">
        <CardBody className="p-6 sm:p-8">
          <h2 className="text-fg text-lg font-semibold">Napisz do nas</h2>
          <p className="text-fg-muted mt-2">
            Czekamy na pytania, zgłoszenia błędów i propozycje nowych funkcji.
          </p>
          <p className="mt-4 text-lg font-medium">
            <a href="mailto:support@drafto.eu" className="doc-link">
              support@drafto.eu
            </a>
          </p>
          <p className="text-fg-muted mt-4 text-sm">
            W sortowaniu wiadomości i odpowiadaniu na nie pomaga nam asystent AI. O tym, co robimy z
            Twoją wiadomością, przeczytasz w dokumencie{" "}
            <Link href={PRIVACY_PATH} className="doc-link">
              Polityka prywatności
            </Link>
            .
          </p>
        </CardBody>
      </Card>

      <div className="doc-prose mt-16">
        <h2>Częste pytania</h2>

        <div className="divide-border-strong divide-y">
          <div className="py-8 first:pt-0 last:pb-0">
            <h3>Jak synchronizować notatki między urządzeniami?</h3>
            <p>
              Notatki synchronizują się automatycznie, gdy masz połączenie z internetem. Zaloguj się
              na to samo konto w przeglądarce (drafto.eu) i w aplikacji mobilnej, a wszystko będzie
              aktualne.
            </p>
          </div>

          <div className="py-8 first:pt-0 last:pb-0">
            <h3>Czy Drafto działa offline?</h3>
            <p>
              Tak. Aplikacja mobilna działa w pełni offline. Notatki utworzone lub zmienione bez
              połączenia zsynchronizują się automatycznie, gdy wróci internet.
            </p>
          </div>

          <div className="py-8 first:pt-0 last:pb-0">
            <h3>Jak usunąć konto?</h3>
            <p>
              Konto oraz wszystkie notatniki, notatki i załączniki usuniesz w aplikacji. Usunięcie
              jest natychmiastowe i trwałe, a do jego wykonania potrzebne jest połączenie z
              internetem:
            </p>
            <ul>
              <li>
                <strong>Przeglądarka:</strong> otwórz <strong>Ustawienia</strong> z menu aplikacji i
                wybierz <strong>Usuń konto</strong>.
              </li>
              <li>
                <strong>iPhone, iPad i Android:</strong> przejdź do karty{" "}
                <strong>Ustawienia</strong> (Settings) i stuknij <strong>Usuń konto</strong> (Delete
                account).
              </li>
              <li>
                <strong>Mac:</strong> kliknij menu <strong>⋯</strong> na dole paska bocznego i
                wybierz <strong>Usuń konto</strong> (Delete account).
              </li>
            </ul>
            <p>
              Jeśli nie masz już aplikacji albo nie możesz się zalogować, napisz na{" "}
              <a href="mailto:support@drafto.eu">support@drafto.eu</a> z adresu, na który założono
              konto. Potwierdzimy prośbę, odpisując na ten adres, i usuniemy konto w ciągu 30 dni.
              Na stronie <Link href={DELETE_ACCOUNT_PATH}>jak usunąć konto</Link> sprawdzisz, co
              zostanie usunięte.
            </p>
          </div>
        </div>
      </div>

      <footer className="border-border-strong text-fg-muted mt-20 flex flex-wrap gap-x-6 gap-y-2 border-t pt-8 text-sm">
        <Link href={DELETE_ACCOUNT_PATH} className="hover:text-fg hover:underline">
          Usuwanie konta
        </Link>
        <Link href={PRIVACY_PATH} className="hover:text-fg hover:underline">
          Polityka prywatności
        </Link>
      </footer>
    </main>
  );
}
