import en from "../../store/metadata/en-US.json";
import pl from "../../store/metadata/pl-PL.json";
import macEn from "../../../desktop/store/metadata/en-US.json";
import macPl from "../../../desktop/store/metadata/pl-PL.json";

// The release train saves these texts to the stores (ADR-0132), so they must fit them. The Mac app
// has its own file for the texts App Store Connect keeps per platform; the name, subtitle and
// privacy link are shared with iOS.
const APP_STORE = { keywords: 100, promotionalText: 170, description: 4000 } as const;
const APP_STORE_SHARED = { name: 30, subtitle: 30 } as const;
const GOOGLE_PLAY = { title: 30, shortDescription: 80, fullDescription: 4000 } as const;

function expectToFit(texts: Record<string, unknown>, limits: Record<string, number>) {
  for (const [field, limit] of Object.entries(limits)) {
    const text = String(texts[field] ?? "");
    expect([field, text.length > 0, text.length <= limit]).toEqual([field, true, true]);
    expect(text).toBe(text.trim());
  }
}

describe.each([
  ["en-US", en, macEn],
  ["pl-PL", pl, macPl],
])("%s store listing", (_locale, listing, mac) => {
  it("fits the App Store on iOS and macOS", () => {
    expectToFit(listing, { ...APP_STORE, ...APP_STORE_SHARED });
    expectToFit(mac, APP_STORE);
  });

  it("fits Google Play", () => {
    expectToFit(listing.googlePlay, GOOGLE_PLAY);
  });
});

it("the Polish listings have the same fields and links to the Polish pages", () => {
  expect(Object.keys(pl)).toEqual(Object.keys(en));
  expect(Object.keys(pl.googlePlay)).toEqual(Object.keys(en.googlePlay));
  expect(Object.keys(macPl)).toEqual(Object.keys(macEn));
  for (const listing of [pl, macPl]) {
    expect([listing.marketingUrl, listing.supportUrl]).toEqual([
      "https://drafto.eu/pl",
      "https://drafto.eu/pl/pomoc",
    ]);
  }
  expect(pl.privacyUrl).toBe("https://drafto.eu/pl/polityka-prywatnosci");
});

it("no listing says that new accounts wait for an approval", () => {
  const all = JSON.stringify([en, pl, macEn, macPl]);
  expect(all).not.toMatch(/approval|approved|zatwierdz/i);
});
