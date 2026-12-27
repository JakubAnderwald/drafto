import {
  DEFAULT_CONTENT_QUOTA_BYTES,
  DEFAULT_STORAGE_QUOTA_BYTES,
  formatMegabytes,
} from "@drafto/shared";
import Link from "next/link";
import type { ReactNode } from "react";
import { policyDates } from "@/app/privacy/policy-dates";
import { Callout } from "@/components/legal/callout";
import { outlineEntry, type OutlineEntry } from "@/components/legal/document-outline";
import { NumberedSection } from "@/components/legal/numbered-section";
import { ProcessorTable, type Processor } from "@/components/legal/processor-table";
import { TableOfContents } from "@/components/legal/table-of-contents";
import { publicPath } from "@/lib/i18n/public-pages";

// The ids match the English policy's, so a link to a section works in both languages.
const SECTIONS = [
  { id: "controller", title: "Kto odpowiada za Twoje dane" },
  { id: "data-we-collect", title: "Jakie dane zbieramy" },
  { id: "how-we-use-your-data", title: "Jak wykorzystujemy Twoje dane" },
  { id: "data-sharing", title: "Komu udostępniamy dane" },
  { id: "connected-ai-assistants", title: "Połączeni asystenci AI (klucze API i MCP)" },
  { id: "international-transfers", title: "Przekazywanie danych za granicę" },
  { id: "storage-and-security", title: "Przechowywanie i bezpieczeństwo danych" },
  { id: "your-rights", title: "Twoje prawa" },
  { id: "retention", title: "Okres przechowywania danych" },
  { id: "children", title: "Prywatność dzieci" },
  { id: "changes", title: "Zmiany polityki prywatności" },
  { id: "contact", title: "Kontakt" },
] as const satisfies readonly OutlineEntry[];

type SectionId = (typeof SECTIONS)[number]["id"];

const section = (id: SectionId) => outlineEntry(SECTIONS, id);

function SectionLink({ id, children }: { id: SectionId; children: ReactNode }) {
  return <a href={`#${section(id).id}`}>{children}</a>;
}

const DELETE_ACCOUNT_PATH = publicPath("accountDelete", "pl");

const PROCESSOR_COLUMNS = ["Usługa", "Cel", "Udostępniane dane"] as const;

const PROCESSORS: readonly Processor[] = [
  {
    service: "Supabase",
    purpose: "Baza danych, logowanie i przechowywanie plików (UE, Irlandia)",
    dataShared:
      "Dane konta, notatki, załączniki, historia notatek, skróty (hash) kluczy API, dni użycia; żądania z Twoich urządzeń, w tym adres IP",
  },
  {
    service: "Vercel",
    purpose: "Hosting drafto.eu i jego API",
    dataShared:
      "Żądania wysyłane do strony, w tym adres IP, dane przeglądarki i dane zawarte w żądaniach",
  },
  {
    service: "Sentry",
    purpose:
      "Śledzenie błędów, monitorowanie wydajności i Session Replay (tylko aplikacja w przeglądarce i serwery drafto.eu)",
    dataShared:
      "Raporty o błędach, adresy stron i żądań, czasy działania, zamaskowane nagrania sesji",
  },
  {
    service: "Resend",
    purpose:
      "E-maile dotyczące konta (potwierdzenie rejestracji, reset hasła, stan konta, usunięcie konta) oraz cotygodniowy raport o korzystaniu z Drafto dla administratorów Drafto",
    dataShared:
      "Twój adres e-mail i treść wiadomości. Raport tygodniowy zawiera tylko sumy oraz ID notatek, które jeden zapis opróżnił z treści: nigdy Twój adres e-mail, imię i nazwisko ani treść notatek",
  },
  {
    service: "Google",
    purpose:
      "Logowanie przez Google (opcjonalne); sprawdzanie połączenia z internetem w aplikacjach na iOS i macOS",
    dataShared:
      "Logowanie, jeśli z niego korzystasz: Google udostępnia Twój adres e-mail i podstawowe dane profilu. Sprawdzanie połączenia: Twój adres IP i dane urządzenia, bez danych konta i notatek",
  },
  {
    service: "Apple",
    purpose: "Logowanie przez Apple (opcjonalne)",
    dataShared:
      "Logowanie; Apple udostępnia Twój adres e-mail oraz, jeśli się na to zgodzisz, imię i nazwisko. Gdy usuwasz konto powiązane z Apple w przeglądarce, na iOS, Androidzie lub macOS, prosimy Apple o zakończenie dostępu Drafto do Twojego Apple ID. W przeglądarce skrypt logowania Apple wczytuje się z serwerów Apple po otwarciu okna usuwania konta, więc Apple otrzymuje Twój adres IP i dane przeglądarki",
  },
  {
    service: "Zoho Mail",
    purpose: "Obsługa skrzynki support@drafto.eu (centrum danych w UE)",
    dataShared: "E-maile, które do nas wysyłasz, wraz z załącznikami",
  },
  {
    service: "Anthropic",
    purpose: "Asystent AI (Claude), który sortuje wiadomości z prośbą o pomoc i pisze odpowiedzi",
    dataShared: "E-maile z prośbą o pomoc, które do nas wysyłasz, z nagłówkami i załącznikami",
  },
  {
    service: "GitHub",
    purpose: "Publiczna lista zgłoszeń błędów i propozycji funkcji",
    dataShared:
      "Twoje zgłoszenie, które zwykle cytuje Twoją wiadomość; późniejsze odpowiedzi w tym wątku; przesłane załączniki; Twój adres e-mail (niewidoczny na stronie zgłoszenia, ale możliwy do odczytania przez API GitHub)",
  },
];

/** The privacy policy in Polish. `policy-en.tsx` is the same text in English. */
export function PolicyPl() {
  const { effective, lastUpdated } = policyDates("pl");
  return (
    <main className="mx-auto max-w-2xl px-6 py-16 sm:py-24">
      <header>
        <h1 className="text-fg text-4xl font-bold tracking-tight">Polityka prywatności</h1>
        <p className="text-fg-muted mt-3 text-sm">
          Obowiązuje od: {effective} &middot; Ostatnia aktualizacja: {lastUpdated}
        </p>
        <p className="text-fg-muted mt-8 text-lg leading-8">
          Drafto („my”) prowadzi aplikacje Drafto na iOS, Androida i macOS oraz stronę drafto.eu
          (łącznie „Usługa”). Ta polityka prywatności wyjaśnia, jakie dane zbieramy, jak je
          wykorzystujemy, komu je udostępniamy i jakie masz prawa.
        </p>
      </header>

      <div className="mt-12">
        <TableOfContents entries={SECTIONS} />
      </div>

      <div className="doc-prose mt-14">
        <NumberedSection {...section("controller")}>
          <p>Administratorem Twoich danych osobowych jest:</p>
          <Callout>
            <address>
              <strong>Jakub Anderwald</strong>
              <br />
              Warszawa, Polska
              <br />
              E-mail: <a href="mailto:support@drafto.eu">support@drafto.eu</a>
            </address>
          </Callout>
        </NumberedSection>

        <NumberedSection {...section("data-we-collect")}>
          <h3>Dane konta</h3>
          <p>
            Konto zakładasz za pomocą adresu e-mail i hasła albo przez Google lub Apple.
            Przechowujemy Twój <strong>adres e-mail</strong>, datę rejestracji, informację, czy
            konto jest aktywne, oraz <strong>język</strong> (polski lub angielski), w którym piszemy
            do Ciebie e-maile: ten, w którym konto powstało, język Twojej aplikacji albo wybrany
            przez Ciebie później.
          </p>
          <ul>
            <li>
              <strong>E-mail i hasło:</strong> hasło obsługuje nasz dostawca uwierzytelniania,
              Supabase, który przechowuje tylko <strong>skrót hasła (hash)</strong>. Nie
              przechowujemy haseł w postaci jawnej.
            </li>
            <li>
              <strong>Logowanie przez Google lub Apple:</strong> hasło nie powstaje, chyba że
              później ustawisz je przez „Nie pamiętasz hasła?”. Otrzymujemy dane, które udostępnia
              nam dostawca logowania. Google udostępnia Twój adres e-mail i podstawowe dane profilu
              (imię i nazwisko oraz link do zdjęcia profilowego). Apple udostępnia Twój adres
              e-mail, który może być prywatnym adresem przekierowującym, a jeśli się na to zgodzisz,
              także imię i nazwisko. Gdy logujesz się przez Apple w aplikacji na iOS, aplikacja nie
              zapisuje Twojego imienia i nazwiska ani nam ich nie przesyła. Supabase przechowuje
              otrzymane dane razem z kontem; samo Drafto korzysta tylko z adresu e-mail. Zalogowanie
              się przez Google lub Apple z adresem e-mail istniejącego konta łączy oba sposoby
              logowania.
            </li>
          </ul>

          <h3>Weryfikacja kont</h3>
          <p>
            Konto w Drafto może założyć każdy i jest ono aktywne od razu po potwierdzeniu adresu
            e-mail. Gdy się rejestrujesz, nasz administrator otrzymuje wiadomość z Twoim adresem
            e-mail i godziną rejestracji, abyśmy mogli wykrywać spam i nadużycia. Możemy zawiesić
            konto używane do spamu lub nadużyć: zawieszone konto nie ma dostępu do swoich notatek,
            dopóki go nie przywrócimy, nic nie jest z niego usuwane, a o przywróceniu informujemy
            e-mailem. Rejestracja, która nigdy nie została aktywowana, może zostać usunięta. Możemy
            też usunąć konto bez żadnych notatek, na przykład nigdy nieużywane, i możemy Cię o tym
            powiadomić e-mailem.
          </p>

          <h3>Notatki i treści</h3>
          <p>
            Twoje notatniki, notatki i załączniki są przechowywane w naszej bazie danych i magazynie
            plików (w Supabase), aby mogły synchronizować się między Twoimi urządzeniami. Treści są
            powiązane z Twoim kontem. Gdy zmieniasz notatkę, zachowujemy wcześniejsze wersje jej
            treści przez maksymalnie 30 dni, aby można je było odzyskać po przypadkowym nadpisaniu.
            Jeśli te wersje zajmują więcej, niż wynosi Twój limit miejsca na notatki, najstarsze z
            nich usuwamy wcześniej.
          </p>
          <p>
            Każde konto ma limit miejsca na załączniki (domyślnie{" "}
            {formatMegabytes(DEFAULT_STORAGE_QUOTA_BYTES, "pl")}), który przechowujemy razem z
            kontem. Zajęte miejsce obliczamy na podstawie rozmiarów Twoich załączników. Każde konto
            ma też limit miejsca na notatki (domyślnie{" "}
            {formatMegabytes(DEFAULT_CONTENT_QUOTA_BYTES, "pl")}), obliczany na podstawie rozmiaru
            treści notatek. Nasz administrator widzi zajęte miejsce i limity każdego konta.
          </p>
          <p>
            Import z Evernote (.enex) i TickTick (CSV) korzysta z plików, które przesyłasz. Nigdy
            nie łączymy się z Twoim kontem Evernote ani TickTick.
          </p>

          <h3>E-maile z prośbą o pomoc</h3>
          <p>
            Gdy piszesz na <a href="mailto:support@drafto.eu">support@drafto.eu</a>, otrzymujemy
            Twój adres e-mail oraz imię i nazwisko w takiej postaci, w jakiej widnieją w wiadomości,
            jej treść, nagłówki i załączniki.{" "}
            <SectionLink id="data-sharing">Sekcja {section("data-sharing").number}</SectionLink>{" "}
            wyjaśnia, kto przetwarza takie wiadomości.
          </p>

          <h3>Dane o urządzeniu i korzystaniu z Drafto</h3>
          <h4>Dni, w których korzystasz z Drafto</h4>
          <p>
            Drafto zapisuje, w które dni z niego korzystasz i w jakim rodzaju aplikacji: w
            przeglądarce, na iOS, Androidzie, macOS albo przez asystenta AI połączonego kluczem API
            (zobacz{" "}
            <SectionLink id="connected-ai-assistants">
              sekcję {section("connected-ai-assistants").number}
            </SectionLink>
            ). Nazywamy je dniami użycia. Aplikacja w przeglądarce zapisuje dzień, gdy otwierasz ją
            po zalogowaniu. Aplikacje na iOS, Androida i macOS zapisują każdy dzień, w którym je
            otwierasz, i wysyłają te dni przy następnej synchronizacji, więc dni spędzone offline
            też się liczą. Dzień asystenta AI jest zapisywany, gdy korzysta on z Drafto za pomocą
            Twojego klucza API, na przykład czyta, przeszukuje lub zmienia Twoje notatki. Samo
            połączenie z Drafto się nie liczy.
          </p>
          <p>
            Dla każdego dnia użycia przechowujemy ID Twojego konta, datę (w UTC) i rodzaj aplikacji.
            Każdej nocy dodajemy liczbę pokazującą, ile razy tego dnia powstała nowa notatka lub
            została zapisana zmiana treści notatki. To tylko liczba: nigdy nie zapisujemy, które
            notatki otwierasz ani co piszesz.
          </p>
          <p>
            Dni użycia służą nam tylko do zrozumienia ogólnego korzystania z Drafto, na przykład ile
            osób używa go w danym tygodniu. Są przechowywane w naszej bazie danych w Supabase przez
            13 miesięcy i usuwane razem z kontem.
          </p>

          <h4>Monitorowanie błędów i wydajności w przeglądarce</h4>
          <p>
            Gdy korzystasz z aplikacji na drafto.eu, używamy Sentry do znajdowania i naprawiania
            błędów. Sentry otrzymuje raporty o awariach i dane o błędach oraz dane o wydajności
            każdego wczytania strony i każdego żądania: adresy stron i żądań, czasy działania oraz
            rodzaj przeglądarki i urządzenia. Adresy żądań mogą zawierać to, co wpisujesz w
            wyszukiwarce, oraz nazwy i tymczasowe linki wyświetlanych załączników, które działają
            przez maksymalnie 7 dni. Raporty o błędach mogą zawierać wewnętrzne ID Twojego konta, a
            jeśli nie uda się wysłać nam powiadomienia o Twojej rejestracji, także Twój adres
            e-mail. Sentry jest skonfigurowane tak, aby nie zbierać adresów IP.
          </p>

          <h4>Session Replay</h4>
          <p>
            Aplikacja w przeglądarce korzysta też z Sentry Session Replay, które nagrywa około 10%
            sesji oraz każdą sesję, w której wystąpi błąd. Nagranie obejmuje układ strony,
            kliknięcia oraz wczytywane strony i żądania. Cały tekst i pola formularzy są maskowane,
            a obrazy domyślnie blokowane, ale adresy żądań są zapisywane i mogą zawierać wyszukiwane
            słowa oraz tymczasowe linki do załączników.
          </p>

          <h4>PostHog (niewłączony)</h4>
          <p>
            Kod aplikacji w przeglądarce zawiera PostHog, narzędzie do analityki produktowej, ale
            nie jest ono włączone: nie skonfigurowano klucza PostHog, więc nic nie jest wysyłane do
            PostHog. Zaktualizujemy tę politykę, zanim włączymy PostHog lub inną zewnętrzną
            analitykę.
          </p>

          <h4>Aplikacje na iOS, Androida i macOS</h4>
          <p>
            Aplikacje na iOS, Androida i macOS nie zawierają żadnego SDK do analityki ani
            raportowania awarii. Nie wysyłają do Drafto raportów o awariach ani danych o korzystaniu
            innych niż opisane wyżej dni użycia. Jeśli nasze serwery drafto.eu nie obsłużą żądania z
            jednej z aplikacji (na przykład usunięcia konta), serwer może zapisać ten błąd w Sentry.
            Apple i Google mogą osobno zbierać dane diagnostyczne z Twojego urządzenia, zależnie od
            jego ustawień i własnych polityk prywatności.
          </p>
          <p>
            Logowanie do aplikacji na macOS przez Google lub Apple oraz otwarcie linku do
            zresetowania hasła na macOS prowadzi przez stronę drafto.eu, która przekazuje wynik do
            aplikacji. Ta strona jest częścią serwisu, więc obejmuje ją opisane wyżej monitorowanie:
            monitorowanie błędów i wydajności w Sentry oraz Session Replay.
          </p>
          <p>
            Aby sprawdzić, czy masz połączenie z internetem, aplikacje na iOS i macOS wysyłają małe
            żądanie do serwera Google (clients3.google.com) mniej więcej raz na minutę, gdy
            urządzenie jest połączone. Google otrzymuje z niego Twój adres IP i podstawowe dane
            urządzenia, ale żadnych danych konta ani notatek.
          </p>

          <h4>Logi hostingu i bazy danych</h4>
          <p>
            Vercel, który hostuje drafto.eu, przetwarza każde żądanie do strony, w tym Twój adres IP
            i dane przeglądarki, oraz przechowuje logi żądań. Supabase, które obsługuje naszą bazę
            danych, logowanie i przechowywanie plików, otrzymuje żądania wysyłane do niego
            bezpośrednio przez aplikacje, w tym Twój adres IP oraz dane urządzenia lub przeglądarki,
            i przechowuje logi żądań oraz logowań.
          </p>

          <h3>Pliki cookie i pamięć przeglądarki</h3>
          <p>
            Strona używa plików cookie tylko po to, aby utrzymać Twoje zalogowanie oraz, jeśli
            wybierzesz język, zapamiętać ten wybór na rok. Bez wyboru używamy języka, o który prosi
            Twoja przeglądarka. Aplikacja w przeglądarce zapisuje w niej też wybrany motyw, jasny
            lub ciemny. W pamięci sesji przeglądarki Session Replay przechowuje znacznik sesji, a
            aplikacja znacznik dnia (ID Twojego konta i dzisiejszą datę), aby zapisać każdy dzień
            użycia tylko raz na sesję przeglądarki. Nie używamy reklamowych ani analitycznych plików
            cookie.
          </p>

          <h3>Dane offline</h3>
          <p>
            Aplikacje na iOS, Androida i macOS przechowują na urządzeniu lokalną kopię Twoich
            notatek w bazie SQLite, aby były dostępne offline. Te dane pozostają na urządzeniu i
            synchronizują się z naszymi serwerami, gdy masz połączenie. Ta sama lokalna baza
            przechowuje do 30 dni użycia, które nie zostały jeszcze wysłane, aż do następnej
            synchronizacji.
          </p>
          <p>
            Aplikacje na iOS, Androida i macOS działają w języku Twojego urządzenia, a jeśli go nie
            obsługują, po angielsku. Jeśli wybierzesz inny, w ustawieniach lub w menu aplikacji na
            macOS, zapisują ten wybór na urządzeniu. Zapisują też język na Twoim koncie, na potrzeby
            naszych e-maili do Ciebie: ten, który wybierzesz, albo język aplikacji, jeśli konto nie
            ma jeszcze żadnego.
          </p>
          <p>
            Aby obrazy w notatkach były widoczne bez połączenia, aplikacje przechowują na urządzeniu
            także kopię załączonych obrazów: każdego obrazu dodanego z tego urządzenia (pozostaje na
            nim również po przesłaniu) oraz obrazów z Twoich notatek, które pobierają z naszych
            serwerów w tle. Inne dodane pliki pozostają na urządzeniu tylko do czasu przesłania. Gdy
            obrazy osiągną limit miejsca (300&nbsp;MB na iPhonie, iPadzie i Androidzie, 1&nbsp;GB na
            macOS), najpierw usuwane są kopie najdłużej nieotwierane; plik, który nie został jeszcze
            w całości przesłany, nigdy nie jest usuwany. Gdy trwale usuniesz notatkę w danej
            aplikacji, kopie jej obrazów zostaną usunięte przy następnym uruchomieniu i
            synchronizacji aplikacji albo wcześniej, gdy zostanie osiągnięty limit. Notatka usunięta
            trwale gdzie indziej (w przeglądarce, w innej aplikacji lub przez automatyczne
            opróżnianie kosza po 30 dniach) nie znika z tej aplikacji, więc kopie jej obrazów też
            pozostają, dopóki nie usuniesz tam notatki, nie usunie ich limit albo się nie
            wylogujesz. Obrazy z notatek w koszu są zachowywane, aby przywrócona notatka nadal je
            pokazywała. Kopie te są pomijane w kopiach zapasowych urządzenia: w kopiach zapasowych
            Androida i w Time Machine na macOS. Na iPhonie i iPadzie aplikacja oznacza je jako
            pomijane w kopiach zapasowych iCloud. Jeśli to oznaczenie się nie uda, aplikacja
            spróbuje ponownie później, a do tego czasu kopie mogą znaleźć się w kopii zapasowej
            iCloud.
          </p>
          <p>
            Lokalna kopia, razem z załącznikami, jest usuwana, gdy wylogujesz się lub usuniesz konto
            w danej aplikacji. Kopie na innych urządzeniach pozostają, dopóki się na nich nie
            wylogujesz albo nie odinstalujesz aplikacji. Jeśli sesja na urządzeniu zakończy się
            sama, na przykład dlatego, że konto zostało usunięte na innym urządzeniu, kopia
            pozostaje, dopóki nie odinstalujesz aplikacji albo nie zaloguje się w niej inne konto.
          </p>
        </NumberedSection>

        <NumberedSection {...section("how-we-use-your-data")}>
          <p>
            Wykorzystujemy Twoje dane w poniższych celach, każdy z podstawą prawną wynikającą z
            RODO:
          </p>
          <ul>
            <li>
              <strong>Świadczenie Usługi:</strong> przechowywanie i synchronizowanie notatek między
              urządzeniami, prowadzenie konta, wysyłanie niezbędnych e-maili dotyczących konta
              (potwierdzenie rejestracji, reset hasła, stan konta), eksport notatek i udostępnianie
              ich asystentom AI, których połączysz.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: wykonanie umowy z Tobą (art. 6 ust. 1 lit. b).
              </span>
            </li>
            <li>
              <strong>Weryfikacja nowych rejestracji:</strong> wykrywanie spamu i nadużyć oraz
              zawieszanie takich kont.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: nasz prawnie uzasadniony interes (art. 6 ust. 1 lit. f).
              </span>
            </li>
            <li>
              <strong>Naprawianie problemów i bezpieczeństwo Usługi:</strong> śledzenie błędów,
              monitorowanie wydajności, Session Replay i logi hostingu.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: nasz prawnie uzasadniony interes, jakim jest niezawodna i
                bezpieczna Usługa (art. 6 ust. 1 lit. f).
              </span>
            </li>
            <li>
              <strong>Zrozumienie ogólnego korzystania:</strong> liczenie na podstawie dni użycia,
              ile osób korzysta z Drafto w danym tygodniu, w jakim rodzaju aplikacji i ile z nich
              wraca.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: nasz prawnie uzasadniony interes, jakim jest wiedza o tym, jak
                używane jest Drafto, abyśmy mogli je ulepszać (art. 6 ust. 1 lit. f).
              </span>
            </li>
            <li>
              <strong>Pomoc:</strong> odpowiadanie na Twoje e-maile z pomocą asystenta AI oraz
              prowadzenie listy zgłoszeń błędów i propozycji funkcji.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: nasz prawnie uzasadniony interes, jakim jest szybkie odpowiadanie i
                ulepszanie Drafto (art. 6 ust. 1 lit. f), albo umowa z Tobą, gdy prośba dotyczy
                Twojego konta (art. 6 ust. 1 lit. b).
              </span>
            </li>
            <li>
              <strong>Wypełnianie obowiązków prawnych:</strong> na przykład odpowiadanie na żądania
              dotyczące Twoich praw.{" "}
              <span className="mt-1 block text-sm">
                Podstawa prawna: obowiązek prawny (art. 6 ust. 1 lit. c).
              </span>
            </li>
          </ul>
          <p>
            W każdej chwili możesz sprzeciwić się przetwarzaniu opartemu na naszym prawnie
            uzasadnionym interesie (zobacz sekcję „
            <SectionLink id="your-rights">{section("your-rights").title}</SectionLink>”).
          </p>
          <Callout>
            <p>
              <strong>Nie</strong> sprzedajemy Twoich danych. <strong>Nie</strong> wykorzystujemy
              treści Twoich notatek do reklam, trenowania modeli AI ani w żadnym innym celu niż
              świadczenie Ci Usługi.
            </p>
          </Callout>
        </NumberedSection>

        <NumberedSection {...section("data-sharing")}>
          <p>
            Do prowadzenia Drafto używamy poniższych usług zewnętrznych. Google i Apple przetwarzają
            Twoje logowanie według własnych polityk prywatności i tylko wtedy, gdy zdecydujesz się
            przez nie logować. Osobno aplikacje na iOS i macOS łączą się z serwerem Google, aby
            sprawdzić połączenie z internetem (zobacz{" "}
            <SectionLink id="data-we-collect">
              sekcję {section("data-we-collect").number}
            </SectionLink>
            ).
          </p>
          <ProcessorTable columns={PROCESSOR_COLUMNS} processors={PROCESSORS} />
          <h3>Jak obsługujemy e-maile z prośbą o pomoc</h3>
          <p>
            Zoho Mail przechowuje wiadomości wysłane na support@drafto.eu w swoim centrum danych w
            UE. Asystent AI (Claude, stworzony przez Anthropic) czyta każdą taką wiadomość, aby ją
            przypisać do kategorii, na wiele pytań odpowiada automatycznie i przygotowuje szkice
            odpowiedzi. Wiadomości, na które nie może odpowiedzieć z pewnością, trafiają do
            człowieka. Prośby o usunięcie konta i żądania dotyczące praw do prywatności zawsze
            obsługuje człowiek, a asystent nie ma dostępu do Twoich notatek ani konta.
          </p>

          <h3>Zgłoszenia błędów i propozycje funkcji</h3>
          <p>
            Jeśli zgłosisz błąd lub zaproponujesz funkcję, możemy zapisać to jako zgłoszenie w
            publicznym repozytorium Drafto w GitHub (github.com/JakubAnderwald/drafto), gdzie może
            je przeczytać każdy. Zgłoszenie zwykle cytuje Twoją wiadomość, a odpowiedzi, które
            później wyślesz w tym samym wątku e-mail, są publikowane w nim jako komentarze.
          </p>
          <p>
            Przesłane załączniki, w tym zrzuty ekranu i inne pliki, trafiają do tego samego
            publicznego repozytorium i są połączone linkiem ze zgłoszeniem. Pozostają w historii
            repozytorium, nawet jeśli zgłoszenie zostanie później usunięte. Twój adres e-mail jest
            zapisany w ukrytych metadanych zgłoszenia: nie widać go na stronie zgłoszenia, ale każdy
            może go odczytać przez API GitHub.
          </p>
          <p>Nie udostępniamy Twoich danych żadnym innym podmiotom, chyba że wymaga tego prawo.</p>
        </NumberedSection>

        <NumberedSection {...section("connected-ai-assistants")}>
          <p>
            W Ustawieniach na drafto.eu możesz utworzyć klucze API, które łączą wybranego asystenta
            AI, na przykład Claude, z Twoimi notatkami przez serwer MCP Drafto pod adresem
            drafto.eu/api/mcp. Dzieje się to wyłącznie na Twoje polecenie. Drafto samo nie wysyła
            Twoich notatek do żadnego dostawcy AI.
          </p>
          <ul>
            <li>
              Klucz daje asystentowi prawo odczytu i zapisu we wszystkich Twoich notatnikach i
              notatkach. Asystent może je wyświetlać, czytać i przeszukiwać; tworzyć, zmieniać i
              przenosić notatki, także do kosza; oraz tworzyć, zmieniać nazwy i usuwać notatniki.
              Usunięcie notatnika trwale usuwa też notatki, które są już w jego koszu.
            </li>
            <li>Klucz nie daje dostępu do plików załączników ani danych Twojego konta.</li>
            <li>
              To, co asystent przeczyta, przetwarza jego dostawca zgodnie z Twoją umową z nim i jego
              polityką prywatności.
            </li>
            <li>
              Unieważnienie klucza w Ustawieniach działa natychmiast. Notatki, które asystent już
              przeczytał, pozostają u niego.
            </li>
            <li>
              Przechowujemy tylko skrót (hash) każdego klucza, jego kilka pierwszych znaków, nadaną
              przez Ciebie nazwę oraz daty utworzenia, ostatniego użycia i unieważnienia.
            </li>
            <li>
              Każdy dzień, w którym asystent używa jednego z Twoich kluczy, jest zapisywany jako
              jeden z Twoich dni użycia z oznaczeniem, że to asystent AI.
            </li>
          </ul>
        </NumberedSection>

        <NumberedSection {...section("international-transfers")}>
          <p>
            Dane Twojego konta, notatki i załączniki są przechowywane w UE. Kilku naszych dostawców
            ma siedzibę w Stanach Zjednoczonych lub może przetwarzać tam dane: Vercel, Sentry,
            Resend, Anthropic, GitHub, Google i Apple. Supabase to także firma z USA, choć
            przechowuje naszą bazę danych w Irlandii.
          </p>
          <p>
            Gdy dane osobowe są przekazywane poza Europejski Obszar Gospodarczy, opieramy się na
            Ramach ochrony danych UE–USA (EU–US Data Privacy Framework) w przypadku dostawców
            objętych ich certyfikacją, a w pozostałych przypadkach na standardowych klauzulach
            umownych Komisji Europejskiej.
          </p>
        </NumberedSection>

        <NumberedSection {...section("storage-and-security")}>
          <ul>
            <li>
              Dane Twojego konta, notatki, załączniki, historię notatek i dni użycia przechowuje
              Supabase w UE (Europa Zachodnia, Irlandia)
            </li>
            <li>
              Żądania do drafto.eu obsługuje Vercel, którego serwery mogą znajdować się poza UE
            </li>
            <li>Wszystkie dane są przesyłane przez HTTPS/TLS</li>
            <li>
              Załączniki są trzymane w prywatnym magazynie i wyświetlane przez tymczasowe linki,
              które wygasają po 7 dniach. Każdy, kto ma taki link, może otworzyć plik, dopóki link
              nie wygaśnie
            </li>
            <li>
              Sesja logowania jest przechowywana w plikach cookie w przeglądarce, w pęku kluczy
              (Keychain) iOS na iPhonie i iPadzie, a na Androidzie w postaci zaszyfrowanej za pomocą
              Android Keystore. Aplikacja na macOS trzyma ją w lokalnej pamięci chronionej
              piaskownicą aplikacji (AsyncStorage) na Twoim Macu, a nie w pęku kluczy macOS
            </li>
            <li>
              Kontrola dostępu, w tym zabezpieczenia na poziomie wierszy bazy danych, ogranicza
              każde konto do jego własnych notatników, notatek i załączników
            </li>
          </ul>
        </NumberedSection>

        <NumberedSection {...section("your-rights")}>
          <p>Masz prawo:</p>
          <ul>
            <li>
              <strong>Uzyskać dostęp</strong> do swoich danych w każdej chwili w Usłudze lub
              poprosić nas o kopię
            </li>
            <li>
              <strong>Wyeksportować</strong> notatki i załączniki w formacie Evernote (.enex) z menu
              aplikacji w przeglądarce. Jeden eksport może objąć do 1000 notatek i 200 MB
              załączników, więc duże konto eksportuj po kilka notatników albo poproś nas o kopię.
              Eksport nie obejmuje notatek w koszu ani wcześniejszych wersji notatek
            </li>
            <li>
              <strong>Usunąć</strong> konto i zapisane w nim dane w każdej chwili w aplikacji w
              przeglądarce, na iOS, Androidzie lub macOS. Usunięcie jest natychmiastowe. Część
              danych przechowywanych poza kontem zostaje zachowana (zobacz sekcję „
              <SectionLink id="retention">{section("retention").title}</SectionLink>”). Zobacz też,{" "}
              <Link href={DELETE_ACCOUNT_PATH}>jak usunąć konto</Link>. Jeśli Twoje konto nie jest
              aktywne, napisz do nas, aby je usunąć
            </li>
            <li>
              <strong>Poprawić</strong> swoje dane: zmieniaj notatki w aplikacji, zresetuj hasło
              przez „Nie pamiętasz hasła?”, a aby zmienić adres e-mail lub poprawić inne dane konta,
              napisz na <a href="mailto:support@drafto.eu">support@drafto.eu</a>
            </li>
            <li>
              <strong>Wycofać</strong> dostęp asystenta AI do swoich notatek, unieważniając jego
              klucz API w Ustawieniach
            </li>
          </ul>
          <p>
            Mieszkańcy UE (RODO): masz też prawo do przenoszenia danych, do ograniczenia
            przetwarzania, do sprzeciwu wobec przetwarzania opartego na naszym prawnie uzasadnionym
            interesie oraz do wniesienia skargi do organu nadzorczego: w Polsce do Prezesa Urzędu
            Ochrony Danych Osobowych (UODO) albo do organu w miejscu Twojego zamieszkania.
          </p>
          <Callout>
            <p>
              Aby skorzystać z prawa, napisz na{" "}
              <a href="mailto:support@drafto.eu">support@drafto.eu</a> z adresu e-mail swojego
              konta. Odpiszemy na ten adres, aby potwierdzić Twoją tożsamość, i odpowiemy w ciągu
              miesiąca.
            </p>
          </Callout>
        </NumberedSection>

        <NumberedSection {...section("retention")}>
          <p>Twoje dane są przechowywane, dopóki Twoje konto jest aktywne.</p>

          <h3>Notatki i notatniki</h3>
          <ul>
            <li>
              Notatki przeniesione do kosza są automatycznie i trwale usuwane z naszych serwerów po
              30 dniach. Możesz też w każdej chwili usunąć je samodzielnie z kosza („Usuń trwale” w
              przeglądarce, „Usuń” (Delete) w aplikacjach na iOS, Androida i macOS)
            </li>
            <li>
              Usunięcie notatnika od razu usuwa go z naszych serwerów razem z notatkami w jego koszu
            </li>
            <li>
              W aplikacjach na iPhone’a, iPada, Androida i macOS notatka zsynchronizowana wcześniej
              z urządzeniem nie znika, gdy zostanie usunięta na naszych serwerach lub na innym
              urządzeniu: pozostaje w tej aplikacji, dopóki jej tam nie usuniesz albo się nie
              wylogujesz
            </li>
            <li>
              Wcześniejsze wersje treści notatki są usuwane automatycznie po 30 dniach albo
              wcześniej, gdy zajmują więcej, niż wynosi Twój limit miejsca na notatki
            </li>
            <li>
              Pliki załączników z trwale usuniętych notatek także są usuwane z magazynu przez
              automatyczne czyszczenie: zwykle od razu, gdy usuwasz je w przeglądarce, i zwykle w
              ciągu jednego dnia, gdy notatkę usuwa automatyczne opróżnianie kosza po 30 dniach albo
              aplikacja na iOS, Androida lub macOS. Jeśli czyszczenie się nie uda, codzienne
              czyszczenie próbuje ponownie, więc usunięcie może potrwać dłużej
            </li>
          </ul>

          <h3>Twoje konto</h3>
          <ul>
            <li>
              Gdy usuwasz konto w aplikacji, od razu usuwamy konto, notatniki, notatki, historię
              notatek, załączniki, klucze API i dni użycia
            </li>
            <li>
              Jeśli logujesz się przez Apple i usuwasz konto w przeglądarce, na iOS, Androidzie lub
              macOS, Apple prosi Cię o potwierdzenie, a my prosimy potem Apple o zakończenie dostępu
              Drafto do Twojego Apple ID. W przeglądarce skrypt logowania Apple wczytuje się z
              serwerów Apple po otwarciu okna usuwania konta, więc Apple otrzymuje Twój adres IP i
              dane przeglądarki. Nie możemy zagwarantować zakończenia tego dostępu: jeśli pominiesz
              ten krok albo coś pójdzie nie tak z nim lub z naszą prośbą do Apple, konto i tak
              zostanie usunięte, a Drafto możesz usunąć samodzielnie w ustawieniach Apple ID
              (zobacz,{" "}
              <Link href={`${DELETE_ACCOUNT_PATH}#sign-in-with-apple`}>
                jak usunąć Drafto ze swojego Apple ID
              </Link>
              )
            </li>
            <li>
              Jeśli poprosisz nas o usunięcie konta e-mailem, zrealizujemy prośbę w ciągu 30 dni
            </li>
            <li>
              Unieważnione klucze API są zachowywane (skrót, kilka pierwszych znaków, nazwa i daty
              opisane wyżej), dopóki nie usuniesz konta
            </li>
            <li>Dni użycia są przechowywane przez 13 miesięcy, a potem usuwane automatycznie</li>
          </ul>

          <h3>Dane przechowywane poza Twoim kontem</h3>
          <ul>
            <li>
              Część danych znajduje się poza Twoim kontem i nie jest usuwana razem z nim: raporty o
              błędach w Sentry i logi żądań w Vercel, które te usługi usuwają po upływie własnych
              okresów przechowywania; e-maile, które z Tobą wymieniliśmy, oraz powiadomienia, które
              nasz administrator otrzymał o Twojej rejestracji lub prośbach o pomoc; a także
              zgłoszenia w GitHub utworzone na podstawie Twoich wiadomości. Aby usunąć te wiadomości
              lub zgłoszenia, napisz na <a href="mailto:support@drafto.eu">support@drafto.eu</a>
            </li>
            <li>
              Nasz system obsługi próśb o pomoc usuwa swoje logi po 30 dniach. Przechowuje szkice i
              uwagi zapisane podczas obsługi Twojej wiadomości, informację, z którego adresu e-mail
              pochodzi dane zgłoszenie (z tematem wiadomości i jej identyfikatorem w Zoho, aby
              informacje o postępach trafiały do tego samego wątku), oraz adresy e-mail, na które
              wysłał automatyczne odpowiedzi, dopóki nie poprosisz nas o ich usunięcie
            </li>
          </ul>
        </NumberedSection>

        <NumberedSection {...section("children")}>
          <p>
            Drafto nie jest przeznaczone dla dzieci poniżej 13 lat. Nie zbieramy świadomie danych od
            dzieci poniżej 13 lat. Jeśli uważasz, że dziecko przekazało nam dane, skontaktuj się z
            nami, a je usuniemy.
          </p>
        </NumberedSection>

        <NumberedSection {...section("changes")}>
          <p>
            Od czasu do czasu możemy aktualizować tę politykę prywatności. O istotnych zmianach
            poinformujemy, publikując nową wersję na tej stronie i zmieniając datę „Ostatnia
            aktualizacja”.
          </p>
        </NumberedSection>

        <NumberedSection {...section("contact")}>
          <p>
            Jeśli masz pytania dotyczące tej polityki prywatności lub chcesz skorzystać ze swoich
            praw, skontaktuj się z nami:
          </p>
          <Callout>
            <p>
              <strong>E-mail:</strong> <a href="mailto:support@drafto.eu">support@drafto.eu</a>
              <br />
              <strong>Strona:</strong> <a href="https://drafto.eu">https://drafto.eu</a>
            </p>
          </Callout>
        </NumberedSection>
      </div>

      <footer className="border-border-strong text-fg-muted mt-20 flex flex-wrap gap-x-6 gap-y-2 border-t pt-8 text-sm">
        <Link href={DELETE_ACCOUNT_PATH} className="hover:text-fg hover:underline">
          Usuwanie konta
        </Link>
        <Link href={publicPath("support", "pl")} className="hover:text-fg hover:underline">
          Pomoc
        </Link>
      </footer>
    </main>
  );
}
