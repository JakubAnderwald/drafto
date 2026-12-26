import en from "../../store/metadata/en-US.json";
import pl from "../../store/metadata/pl-PL.json";

// App Store Connect: name and subtitle 30, keywords 100, description 4,000. Play Console: title
// 30, short description (our subtitle) 80, full description 4,000.
const LIMITS = { name: 30, subtitle: 30, keywords: 100, description: 4000 } as const;

describe.each([
  ["en-US", en],
  ["pl-PL", pl],
])("%s store listing", (_locale, listing) => {
  it.each(Object.entries(LIMITS))("%s fits in %i characters", (field, limit) => {
    const text = listing[field as keyof typeof LIMITS];
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(limit);
  });
});

it("the Polish listing has the same fields and links to the Polish pages", () => {
  expect(Object.keys(pl)).toEqual(Object.keys(en));
  expect([pl.marketingUrl, pl.privacyUrl, pl.supportUrl]).toEqual([
    "https://drafto.eu/pl",
    "https://drafto.eu/pl/polityka-prywatnosci",
    "https://drafto.eu/pl/pomoc",
  ]);
});
