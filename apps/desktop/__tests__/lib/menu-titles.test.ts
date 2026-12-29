import { readFileSync } from "fs";
import { join } from "path";
import { englishNativeTranslator, nativeTranslator } from "@drafto/shared/i18n/native";

import { menuTitles } from "@/lib/native/menu-titles";

const source = readFileSync(
  join(__dirname, "../../macos/Drafto-macOS/DraftoMenuManager.mm"),
  "utf8",
);
const english = menuTitles(englishNativeTranslator);
const polish = menuTitles(nativeTranslator("pl"));

describe("menuTitles", () => {
  it("has a title for every key the native menu uses, and no other", () => {
    const used = [...source.matchAll(/WithTitleKey:@"([^"]+)"/g)].map(([, key]) => key);
    expect(used.length).toBeGreaterThan(0);
    expect(new Set(used).size).toBe(used.length);
    expect([...used].sort()).toEqual(Object.keys(english).sort());
  });

  it("leaves no text in the native menu but the app's name", () => {
    const literals = [...source.matchAll(/initWithTitle:@"([^"]*)"/g)].map(([, title]) => title);
    expect(new Set(literals)).toEqual(new Set(["", "Drafto", "Main Menu"]));
  });

  it("reaches the native side: React Native can't convert one declared with string values", () => {
    expect(source).toContain("RCT_EXPORT_METHOD(setupMenus:(NSDictionary *)titles)");
  });

  it("titles the menus in the reader's language", () => {
    expect(english).toMatchObject({
      file: "File",
      closeWindow: "Close Window",
      findNext: "Find Next",
    });
    expect(polish).toMatchObject({
      file: "Plik",
      closeWindow: "Zamknij okno",
      findNext: "Znajdź następne",
    });
  });
});
